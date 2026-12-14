import type { HeadCheckRunInput, HeadCommitStatusInput, RequiredCheckSpec, RequiredContextsRead } from './action/router.ts'
import type { AgentDriver } from './drivers/types.ts'
import type { OnboardExecFn } from './onboard.ts'
import type { ClassifierMode, ClassifierPolicyDecision } from './presets/classifier.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { CiEvidenceStatus, PullRequestAssessment } from './presets/scoring.ts'
import type { DaemonProfile } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobSpec,
  ReviewFindingProposal,
  SafeOutputProposal,
} from './protocol.ts'
import type { PolicyFileReader } from './repo-policy.ts'
import type { ReviewRiskFlag } from './review-format.ts'
import type { JsonObject, Result, TaskFailure, Usage } from './types.ts'
import { Buffer } from 'node:buffer'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml'
import { computeHeadCiAssessment } from './action/router.ts'
import {
  buildDriverSystemPrompt,
  createDefaultDrivers,
  extractProposalsFromText,
  probeAllDrivers,
  selectReadyDriver,
} from './drivers/index.ts'
import { githubObject } from './github-auth.ts'
import { hasGitHubPullRequestBinaryFile, mapGitHubPullRequestFiles } from './github.ts'
import { resolvePulldLicense } from './license.ts'
import { buildFourAxisClassifierPrompt, evaluateClassifierPolicy, resolveReviewClassification } from './presets/classifier.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { isPresetBucket } from './presets/policy.ts'
import {
  assessPullRequest,
  hasAdvisoryFindingRisk,
  isBlockingFinding,
  resolvePullRequestValue,
  sanitizeConfidence,
  sortReviewFindings,
} from './presets/scoring.ts'
import { mergeFindingsPreferringStricter, shouldRunDedicatedSecurityPass } from './presets/security.ts'
import { probeBwrapAvailable } from './process-runner.ts'
import { DEFAULT_DAEMON_PROFILE, loadDaemonProfile } from './profile.ts'
import { MAX_PROMPT_CHARS } from './protocol.ts'
import { loadEffectiveRepoPulldConfigFromReader } from './repo-policy.ts'
import {
  cleanFindingSummary,
  formatAttributionFooter,
  isListedFollowUpFinding,
  plural,
  renderCanonicalReviewComment,
} from './review-format.ts'
import { prepareJobSandbox } from './sandbox.ts'
import { neutralizeGitHubMarkdown, redactSecrets, scrubProposal } from './scrubber.ts'
import { buildStrippedSnapshot } from './snapshot.ts'
import { err, isPlainObject, ok } from './types.ts'

const execFileAsync = promisify(execFile)

const MAX_DIFF_CHARS = 120_000
const MAX_RULE_FILE_CHARS = 4_000
const MAX_TOTAL_RULE_CHARS = 16_000
const LOCAL_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_OUTPUT_CHARS = 512 * 1024
const LOCAL_BRANCH_SYNTHETIC_PR_NUMBER = 1
const MAX_CI_API_PAGES = 10
const CI_API_PAGE_SIZE = 100
const GITHUB_COMPARE_MAX_FILES = 300
const MAX_PR_FILES_PAGES = 30
const PR_FILES_PAGE_SIZE = 100
const COMMIT_SHA_40_PATTERN = /^[0-9a-f]{40}$/i
const TRUSTED_RULE_FILES = ['REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md'] as const
const ROOT_TRUSTED_RULE_SET = new Set<string>(TRUSTED_RULE_FILES)

const CREDENTIAL_FILE_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.ovpn',
])

const CREDENTIAL_EXACT_NAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  '.credentials.json',
  'credentials.json',
  'service-account.json',
  'serviceaccount.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'daemon.env',
])

const CREDENTIAL_DIR_SEGMENTS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
])

const PRIVATE_SSH_KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const

/** Returns true when a repo-relative path points to an environment, private key, or credential file. */
export function isSensitiveCredentialPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!normalized)
    return false
  const segments = normalized.split('/').map(s => s.toLowerCase())
  for (const segment of segments) {
    if (CREDENTIAL_DIR_SEGMENTS.has(segment))
      return true
  }
  const lowerName = segments.at(-1) ?? ''
  if (CREDENTIAL_EXACT_NAMES.has(lowerName) || lowerName.startsWith('.env.'))
    return true
  if (lowerName === 'auth.json' && (segments.includes('.codex') || segments.includes('opencode')))
    return true
  for (const prefix of PRIVATE_SSH_KEY_PREFIXES) {
    if ((lowerName === prefix || lowerName.startsWith(`${prefix}.`)) && !lowerName.endsWith('.pub'))
      return true
  }
  const dotIdx = lowerName.lastIndexOf('.')
  if (dotIdx > 0 && CREDENTIAL_FILE_EXTENSIONS.has(lowerName.slice(dotIdx)))
    return true
  return false
}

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
  /** Optional Bubblewrap availability override (probed automatically when omitted). */
  bwrapAvailable?: boolean
  /** Explicitly opt out of required OS filesystem isolation (Bubblewrap / bwrap) when unavailable. */
  unsafeNoSandbox?: boolean
  /** Set false to skip running an isolated second security turn (withholds Ready when security pass is required). */
  dedicatedSecurityPass?: boolean
  signal?: AbortSignal
  onLog?: (line: string) => void
}

export interface LocalReviewResult {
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
  riskFlag?: ReviewRiskFlag
  summary: string
  worth?: number
  value?: number
  easeFloor?: number
  risk?: 'Contained' | 'Reviewable' | 'Sensitive'
  findings: ReviewFindingProposal[]
  blockingCount: number
  followUpCount: number
  floor?: MergeRiskFloorResult
  assessment?: PullRequestAssessment
  usage?: Usage
  renderedMarkdown: string
  postedUrl?: string
  hideBranding?: boolean
  customFooter?: string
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
      if (parsedUrl.protocol === 'https:' && parsedUrl.hostname && pathMatch?.[1] && pathMatch[2]) {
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

async function defaultLocalExec(
  command: string,
  args: readonly string[],
  options: { input?: string, cwd?: string } = {},
): Promise<LocalExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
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
      rejectExec(new Error(`Command "${command}" timed out after ${LOCAL_EXEC_TIMEOUT_MS}ms.`))
    }, LOCAL_EXEC_TIMEOUT_MS)

    const finishResolve = (result: LocalExecResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_EXEC_OUTPUT_CHARS)
        stdoutTruncated = true
      if (stdout.length < MAX_EXEC_OUTPUT_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_OUTPUT_CHARS - stdout.length)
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
  options: { input?: string, cwd?: string } = {},
): Promise<Result<LocalExecResult, TaskFailure>> {
  return Promise.resolve()
    .then(() => execFn(command, args, options) as Promise<LocalExecResult>)
    .then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute "${command}": ${error instanceof Error ? error.message : String(error)}`,
    }))
}

function isOutputTruncated(res: LocalExecResult): boolean {
  return res.stdoutTruncated === true || res.stdout.length >= MAX_EXEC_OUTPUT_CHARS
}

async function resolveGitRepoRoot(execFn: OnboardExecFn, cwd: string): Promise<string | undefined> {
  const res = await safeExec(execFn, 'git', ['rev-parse', '--show-toplevel'], { cwd })
  if (res._tag === 'Ok' && res.value.exitCode === 0) {
    const top = res.value.stdout.trim()
    if (top.length > 0 && isAbsolute(top))
      return resolve(top)
  }
  return undefined
}

function ghApiArgs(endpoint: string, hostname?: string, extraArgs: readonly string[] = []): string[] {
  return ['api', ...extraArgs, endpoint, ...(hostname ? ['--hostname', hostname] : [])]
}

async function detectOriginRepository(
  execFn: OnboardExecFn,
  cwd: string,
): Promise<{ repository: string, hostname?: string } | undefined> {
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

async function detectDefaultBaseRef(execFn: OnboardExecFn, cwd: string): Promise<string | undefined> {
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

function extractBaseSpecFromRange(ref: string): string {
  const threeDot = ref.indexOf('...')
  if (threeDot !== -1)
    return ref.slice(0, threeDot).trim() || 'HEAD'
  const twoDot = ref.indexOf('..')
  if (twoDot !== -1)
    return ref.slice(0, twoDot).trim() || 'HEAD'
  return ref.trim()
}

function createGitCommitFileReader(execFn: OnboardExecFn, cwd: string, commitSha: string): PolicyFileReader {
  return async (relativePath: string): Promise<Result<string | null, TaskFailure>> => {
    const normalizedPath = relativePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    const treeRes = await safeExec(execFn, 'git', ['ls-tree', '--', commitSha, normalizedPath], { cwd })
    if (treeRes._tag === 'Err')
      return treeRes
    if (treeRes.value.exitCode !== 0)
      return err({ _tag: 'Configuration', message: `Cannot inspect ${normalizedPath} at base commit ${commitSha.slice(0, 7)}.` })
    const trimmed = treeRes.value.stdout.trim()
    if (trimmed.length === 0)
      return ok(null)
    const firstLine = trimmed.split('\n')[0] ?? ''
    const tabIndex = firstLine.indexOf('\t')
    const meta = tabIndex >= 0 ? firstLine.slice(0, tabIndex) : ''
    const pathCol = tabIndex >= 0 ? firstLine.slice(tabIndex + 1) : ''
    const match = /^(\d{6}) (\w+) [0-9a-f]+$/.exec(meta)
    if (!match || (match[1] !== '100644' && match[1] !== '100755') || match[2] !== 'blob' || pathCol !== normalizedPath)
      return err({ _tag: 'Configuration', message: `${normalizedPath} at base commit ${commitSha.slice(0, 7)} must be a regular file.` })

    const showRes = await safeExec(execFn, 'git', ['show', `${commitSha}:${normalizedPath}`], { cwd })
    if (showRes._tag === 'Err')
      return showRes
    if (showRes.value.exitCode !== 0)
      return err({ _tag: 'Configuration', message: `Cannot read ${normalizedPath} from base commit ${commitSha.slice(0, 7)}.` })
    return ok(showRes.value.stdout)
  }
}

function createGhCommitFileReader(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  commitSha: string,
  hostname?: string,
): PolicyFileReader {
  return async (relativePath: string): Promise<Result<string | null, TaskFailure>> => {
    const normalizedPath = relativePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '')
    const encodedPath = normalizedPath.split('/').map(encodeURIComponent).join('/')
    const res = await safeExec(
      execFn,
      'gh',
      ghApiArgs(`repos/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(commitSha)}`, hostname),
      { cwd },
    )
    if (res._tag === 'Err')
      return res
    if (res.value.exitCode !== 0) {
      const detail = `${res.value.stderr} ${res.value.stdout}`.toLowerCase()
      if (detail.includes('404') || detail.includes('not found'))
        return ok(null)
      return err({ _tag: 'Permanent', message: `Cannot read ${normalizedPath} at base commit ${commitSha.slice(0, 7)} via gh api.` })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(res.value.stdout)
    }
    catch {
      return err({ _tag: 'Permanent', message: `Invalid JSON reading ${normalizedPath} at ${commitSha.slice(0, 7)}.` })
    }
    const obj = githubObject(parsed)
    if (!obj || obj.type !== 'file' || typeof obj.content !== 'string')
      return err({ _tag: 'Configuration', message: `${normalizedPath} at base commit ${commitSha.slice(0, 7)} must be a regular file.` })
    const decoded = obj.encoding === 'base64'
      ? Buffer.from(obj.content.replaceAll(/\s+/g, ''), 'base64').toString('utf8')
      : obj.content
    return ok(decoded)
  }
}

async function loadTrustedRuleContextFromReader(
  readFileAtBase: PolicyFileReader,
): Promise<Result<Array<{ name: string, content: string }>, TaskFailure>> {
  const loaded: Array<{ name: string, content: string }> = []
  let totalChars = 0
  for (const fileName of TRUSTED_RULE_FILES) {
    if (totalChars >= MAX_TOTAL_RULE_CHARS)
      break
    const fileRes = await readFileAtBase(fileName)
    if (fileRes._tag === 'Err')
      return fileRes
    const trimmed = fileRes.value?.trim() ?? ''
    if (!trimmed)
      continue
    const remaining = MAX_TOTAL_RULE_CHARS - totalChars
    const snippet = trimmed.slice(0, Math.min(MAX_RULE_FILE_CHARS, remaining))
    loaded.push({ name: fileName, content: snippet })
    totalChars += snippet.length
  }
  return ok(loaded)
}

function parseRequiredAppId(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : undefined
}

async function fetchRequiredContextsViaGh(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  baseRef: string | undefined,
  hostname?: string,
): Promise<RequiredContextsRead> {
  const branch = baseRef?.trim()
  if (!branch)
    return { _tag: 'Unknown', reason: 'base branch is unknown' }
  const encodedBranch = encodeURIComponent(branch)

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
  return { _tag: 'Known', contexts, checks }
}

async function fetchPrCiStatusViaGh(
  execFn: OnboardExecFn,
  cwd: string,
  repository: string,
  baseRef: string | undefined,
  headSha: string,
  mergeCommitSha?: string,
  hostname?: string,
): Promise<CiEvidenceStatus> {
  const readCheckRuns = async (commitSha: string): Promise<{ checkRuns: HeadCheckRunInput[], complete: boolean }> => {
    const encodedCommit = encodeURIComponent(commitSha)
    const checkRuns: HeadCheckRunInput[] = []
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

  const readCommitStatuses = async (commitSha: string): Promise<{ commitStatuses: HeadCommitStatusInput[], complete: boolean }> => {
    const encodedCommit = encodeURIComponent(commitSha)
    const commitStatuses: HeadCommitStatusInput[] = []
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
        commitStatuses.push({ context: st.context, state: st.state })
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
    checkRuns: HeadCheckRunInput[]
    commitStatuses: HeadCommitStatusInput[]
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

  const assessment = computeHeadCiAssessment({
    checkRuns: chosenEvidence.checkRuns,
    commitStatuses: chosenEvidence.commitStatuses,
    requiredContexts,
    excludePulld: false,
  })
  if (assessment.status === 'failed')
    return 'failing'
  // Without a valid GitHub test-merge commit, Ready cannot be proven even if head.sha passed.
  if (!validMergeSha || !readComplete || requiredContexts._tag === 'Unknown')
    return 'missing'
  if (assessment.status === 'passed')
    return 'passing'
  return 'pending'
}

function isRepoPulldConfigPath(relPath: string): boolean {
  return relPath === '.pulld.yaml' || relPath.endsWith('/.pulld.yaml')
}

/**
 * Stages only git-tracked regular files (excluding untracked, gitignored, symlinked,
 * credential, and working-tree rule/policy files) into a clean directory before snapshot packing.
 */
export async function stageTrackedLocalWorkspace(options: {
  cwd: string
  stagingDir: string
  rules: readonly { name: string, content: string }[]
  exec?: OnboardExecFn
}): Promise<Result<{ stagedFiles: number, skippedCredentialPaths: string[] }, TaskFailure>> {
  const execFn = options.exec ?? defaultLocalExec
  const listed = await safeExec(execFn, 'git', ['ls-files', '-z'], { cwd: options.cwd })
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
  const skippedCredentialPaths: string[] = []
  let stagedFiles = 0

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
    if (isRepoPulldConfigPath(relPath) || ROOT_TRUSTED_RULE_SET.has(relPath))
      continue
    if (isSensitiveCredentialPath(relPath)) {
      skippedCredentialPaths.push(relPath)
      continue
    }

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
    stagedFiles++
  }

  for (const rule of options.rules) {
    const dest = join(options.stagingDir, rule.name)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, rule.content, 'utf8')
    stagedFiles++
  }

  return ok({ stagedFiles, skippedCredentialPaths })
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

function extractStructuredPostReview(
  proposals: readonly SafeOutputProposal[],
  finalText: string,
  expectedPrNumber: number,
  isLocalBranchReview: boolean,
): Extract<SafeOutputProposal, { type: 'post_review' }> | undefined {
  const isMatchingPostReview = (
    proposal: SafeOutputProposal,
  ): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> =>
    proposal.type === 'post_review'
    && proposal.findings !== undefined
    && (proposal.prNumber === expectedPrNumber || (isLocalBranchReview && proposal.prNumber === 0))

  const directPostReviews = proposals.filter(
    (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
  )
  if (directPostReviews.length > 0) {
    if (directPostReviews.length !== 1 || !isMatchingPostReview(directPostReviews[0]!))
      return undefined
    const single = directPostReviews[0]!
    return single.prNumber === expectedPrNumber ? single : { ...single, prNumber: expectedPrNumber }
  }

  // If a driver emitted `prNumber: 0` for a local branch review, normalize inside fenced JSON before strict parsing.
  const candidateText = isLocalBranchReview
    ? finalText.replace(/"prNumber"\s*:\s*0\b/g, `"prNumber": ${expectedPrNumber}`)
    : finalText
  const extracted = extractProposalsFromText(candidateText, ['post_review'])
  const extractedPostReviews = extracted.filter(
    (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
  )
  if (extractedPostReviews.length !== 1 || !isMatchingPostReview(extractedPostReviews[0]!))
    return undefined
  const matched = extractedPostReviews[0]!
  return matched.prNumber === expectedPrNumber ? matched : { ...matched, prNumber: expectedPrNumber }
}

function getSandboxAuthRejectionDetail(kind: ConcreteAgentBackend, env: NodeJS.ProcessEnv): string | undefined {
  if (kind === 'http')
    return undefined
  if (kind === 'codex') {
    if (env.OPENAI_API_KEY?.trim() || env.CODEX_API_KEY?.trim())
      return undefined
    return 'Codex in a sandbox requires OPENAI_API_KEY or CODEX_API_KEY. Pulld does not copy host auth.json into job sandboxes.'
  }
  if (kind === 'opencode') {
    if (
      env.ANTHROPIC_API_KEY?.trim()
      || env.OPENAI_API_KEY?.trim()
      || env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()
      || env.OPENROUTER_API_KEY?.trim()
    ) {
      return undefined
    }
    return 'OpenCode in a sandbox requires ANTHROPIC_API_KEY, OPENAI_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY, or OPENROUTER_API_KEY.'
  }
  if (kind === 'claude')
    return 'Claude Code relies on host stored credentials kept outside Bubblewrap. Use codex (OPENAI_API_KEY), opencode (API key), http (PULLD_HTTP_BASE_URL), or pass --unsafe-no-sandbox.'
  return 'Antigravity CLI relies on host stored credentials kept outside Bubblewrap. Use codex (OPENAI_API_KEY), opencode (API key), http (PULLD_HTTP_BASE_URL), or pass --unsafe-no-sandbox.'
}

function withSandboxCompatibleAuthProbe(driver: AgentDriver, env: NodeJS.ProcessEnv): AgentDriver {
  return {
    ...driver,
    async probe(signal?: AbortSignal) {
      const rejection = getSandboxAuthRejectionDetail(driver.id, env)
      if (rejection)
        return { kind: driver.id, id: driver.id, ready: false, detail: rejection }
      return driver.probe(signal)
    },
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
  diffText: string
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
    '- "body": concise 1-2 sentence summary (empty string if clean)',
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

  const headerText = sections.join('\n')
  const availableDiffBudget = Math.max(4_000, Math.min(MAX_DIFF_CHARS, MAX_PROMPT_CHARS - headerText.length - 512))
  const truncatedDiff = input.diffText.length > availableDiffBudget
    ? `${input.diffText.slice(0, availableDiffBudget)}\n... [diff truncated at ${availableDiffBudget} chars]`
    : input.diffText

  return `${headerText}\n\nDiff:\n\`\`\`diff\n${truncatedDiff}\n\`\`\``
}

/** Formats a crisp, human-readable W·C·E review verdict and findings summary for stdout. */
export function formatLocalReviewTerminalOutput(result: LocalReviewResult, options?: {
  hideBranding?: boolean
  customFooter?: string
}): string {
  if (result.status === 'no_changes')
    return `No changes to review (${result.targetLabel}).\n`

  const verdictLabel: Record<LocalReviewResult['verdict'], string> = {
    ready: 'Ready',
    review: result.riskFlag?.kind === 'delicate' ? 'Delicate' : 'Review',
    blocked: 'Blocked',
    dismiss: 'Dismissal recommended',
    no_changes: 'No changes',
  }

  const metrics: string[] = []
  if (result.value !== undefined)
    metrics.push(`W/V=${result.value}`)
  else if (result.worth !== undefined)
    metrics.push(`W=${result.worth}/5`)
  if (result.findings.length > 0) {
    const topConfidence = Math.max(...result.findings.map(f => sanitizeConfidence(f.confidence)))
    metrics.push(`C=${topConfidence}%`)
  }
  if (result.easeFloor !== undefined)
    metrics.push(`E=${result.easeFloor}/5`)
  if (result.risk)
    metrics.push(`risk=${result.risk}`)
  if (result.ciStatus)
    metrics.push(`ci=${result.ciStatus}`)

  const lines: string[] = [
    `${verdictLabel[result.verdict]} (${result.targetLabel})${metrics.length > 0 ? ` · ${metrics.join(' · ')}` : ''}`,
    `Preset: ${result.preset}${result.backend ? ` · Agent provider: ${result.backend}${result.model ? ` (${result.model})` : ''}` : ''}`,
  ]

  if (result.riskFlag?.reason && result.verdict === 'review')
    lines.push(`Needs human review: ${result.riskFlag.reason}`)

  if (result.summary)
    lines.push('', result.summary)

  const blocking = sortReviewFindings(
    result.findings.filter(isBlockingFinding).map(f => ({
      finding: f,
      severity: f.severity,
      confidence: f.confidence,
      path: f.path ?? '',
      line: f.line ?? 0,
    })),
  ).map(entry => entry.finding)

  const followUps = sortReviewFindings(
    result.findings.filter(isListedFollowUpFinding).map(f => ({
      finding: f,
      severity: f.severity,
      confidence: f.confidence,
      path: f.path ?? '',
      line: f.line ?? 0,
    })),
  ).map(entry => entry.finding)

  if (blocking.length > 0) {
    lines.push('', `Blocking findings (${blocking.length}):`)
    for (let i = 0; i < blocking.length; i++) {
      const f = blocking[i]!
      const loc = f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : ''
      lines.push(`  ${i + 1}. [${f.severity} ${sanitizeConfidence(f.confidence)}%] ${cleanFindingSummary(f.summary)}${loc ? ` (${loc})` : ''}`)
      if (f.fix)
        lines.push(`     Fix: ${f.fix.trim()}`)
      else if (f.proof)
        lines.push(`     Proof: ${f.proof.trim()}`)
    }
  }
  else if (result.verdict === 'ready') {
    lines.push('', 'No blocking findings.')
  }

  if (followUps.length > 0) {
    lines.push('', `Follow-ups (${plural(followUps.length, 'note')}):`)
    for (const f of followUps) {
      const loc = f.path ? `${f.path}${f.line ? `:${f.line}` : ''}` : ''
      lines.push(`  - [${f.severity} ${sanitizeConfidence(f.confidence)}%] ${cleanFindingSummary(f.summary)}${loc ? ` (${loc})` : ''}`)
    }
  }

  if (result.postedUrl)
    lines.push('', `Posted review comment: ${result.postedUrl}`)

  const attribution = formatAttributionFooter({
    ...(options?.hideBranding ? { hideBranding: true } : {}),
    ...(options?.customFooter ? { customFooter: options.customFooter } : {}),
  })
  if (attribution) {
    const plainAttribution = attribution.replace(/<[^>]+>/g, '').trim()
    if (plainAttribution)
      lines.push('', plainAttribution)
  }

  return `${lines.join('\n')}\n`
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
  const execFn = options.exec ?? defaultLocalExec
  const cwd = await resolveGitRepoRoot(execFn, initialCwd) ?? initialCwd

  const parsedTarget = parseReviewTarget(options.target)
  const prNumber = options.prNumber ?? (parsedTarget._tag === 'PullRequest' ? parsedTarget.prNumber : undefined)
  let repository = parsedTarget._tag === 'PullRequest' ? parsedTarget.repository : undefined
  let githubHostname = parsedTarget._tag === 'PullRequest' ? parsedTarget.hostname : undefined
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
  let changeDataIncompleteReason: string | undefined
  let targetLabel = ''
  let ciStatus: CiEvidenceStatus = 'missing'
  let readBaseFile: PolicyFileReader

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
      const res = await safeExec(execFn, 'gh', ghApiArgs(url, githubHostname), { cwd })
      if (res._tag === 'Err' || res.value.exitCode !== 0 || isOutputTruncated(res.value)) {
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
    if (!repository) {
      const detected = await detectOriginRepository(execFn, cwd)
      repository = detected?.repository
      githubHostname ??= detected?.hostname
    }
    if (!repository) {
      return err({
        _tag: 'Configuration',
        message: `Cannot determine owner/repo for PR #${prNumber}. Pass a GitHub PR URL, or run inside a git repo with an origin remote.`,
      })
    }

    const prMetaRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/pulls/${prNumber}`, githubHostname), { cwd })
    if (prMetaRes._tag === 'Err')
      return prMetaRes
    if (prMetaRes.value.exitCode !== 0) {
      const detail = (prMetaRes.value.stderr || prMetaRes.value.stdout).trim() || `exit code ${prMetaRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to inspect PR #${prNumber} via gh api: ${detail}` })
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
      safeExec(execFn, 'gh', ghApiArgs(comparePath, githubHostname), { cwd }),
      safeExec(execFn, 'gh', ghApiArgs(comparePath, githubHostname, ['-H', 'Accept: application/vnd.github.v3.diff']), { cwd }),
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

    if (isOutputTruncated(compareJsonRes.value) || isOutputTruncated(compareDiffRes.value))
      changeDataIncompleteReason = `PR #${prNumber} diff or metadata output was truncated before review.`

    let compareObj: Record<string, unknown> | null = null
    if (!isOutputTruncated(compareJsonRes.value)) {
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
        changeDataIncompleteReason ??= paged.reason ?? `PR #${prNumber} file list is incomplete.`
    }

    files = mapGitHubPullRequestFiles(rawFiles)
    diffText = compareDiffRes.value.stdout
    hasBinaryFiles = hasGitHubPullRequestBinaryFile(rawFiles)
      || /^(?:Binary files .+ differ|GIT binary patch)$/m.test(diffText)
    targetLabel = `${repository}#${prNumber}`
    ciStatus = await fetchPrCiStatusViaGh(execFn, cwd, repository, baseRef, headSha, mergeCommitSha, githubHostname)
    readBaseFile = createGhCommitFileReader(execFn, cwd, repository, baseSha, githubHostname)
    policyBaseSha = baseSha
  }
  else {
    const detected = await detectOriginRepository(execFn, cwd)
    repository = detected?.repository
    githubHostname ??= detected?.hostname
    const headRes = await safeExec(execFn, 'git', ['rev-parse', '--verify', 'HEAD^{commit}'], { cwd })
    if (headRes._tag === 'Ok' && headRes.value.exitCode === 0)
      headSha = headRes.value.stdout.trim() || undefined

    const resolvedBase = baseRef ?? await detectDefaultBaseRef(execFn, cwd)
    if (!resolvedBase) {
      return err({
        _tag: 'Configuration',
        message: 'Cannot detect a default base branch (origin/HEAD, main, or master). Pass --base <ref> so policy and diff load from a trusted base commit.',
      })
    }
    baseRef = resolvedBase

    const isExplicitRange = resolvedBase.includes('..')
    const baseSpec = extractBaseSpecFromRange(resolvedBase)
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

    const diffRange = isExplicitRange ? resolvedBase : `${resolvedBase}...HEAD`

    const collectLocalDiff = async (rangeArg: string): Promise<Result<{ diff: string, files: PullRequestFile[], hasBinaryFiles: boolean, truncated: boolean }, TaskFailure>> => {
      const diffRes = await safeExec(
        execFn,
        'git',
        [
          '-c',
          'diff.noprefix=false',
          '-c',
          'diff.mnemonicPrefix=false',
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          '-M',
          '--unified=3',
          rangeArg,
        ],
        { cwd },
      )
      if (diffRes._tag === 'Err')
        return diffRes
      if (diffRes.value.exitCode !== 0) {
        const detail = (diffRes.value.stderr || diffRes.value.stdout).trim() || `exit code ${diffRes.value.exitCode}`
        return err({ _tag: 'Configuration', message: `Failed to compute git diff for "${rangeArg}": ${detail}` })
      }
      const [numstatZRes, nameStatusZRes] = await Promise.all([
        safeExec(execFn, 'git', ['diff', '-M', '--numstat', '-z', rangeArg], { cwd }),
        safeExec(execFn, 'git', ['diff', '-M', '--name-status', '-z', rangeArg], { cwd }),
      ])
      const diffTruncated = isOutputTruncated(diffRes.value)
      if (numstatZRes._tag === 'Ok' && numstatZRes.value.exitCode === 0) {
        const parsedFiles = parseGitDiffFilesZ(
          numstatZRes.value.stdout,
          nameStatusZRes._tag === 'Ok' && nameStatusZRes.value.exitCode === 0 ? nameStatusZRes.value.stdout : undefined,
        )
        const truncated = diffTruncated
          || isOutputTruncated(numstatZRes.value)
          || (nameStatusZRes._tag === 'Ok' && isOutputTruncated(nameStatusZRes.value))
        return ok({ diff: diffRes.value.stdout, files: parsedFiles.files, hasBinaryFiles: parsedFiles.hasBinaryFiles, truncated })
      }
      const plainNumstatRes = await safeExec(execFn, 'git', ['diff', '-M', '--numstat', rangeArg], { cwd })
      const fallbackFiles = plainNumstatRes._tag === 'Ok' && plainNumstatRes.value.exitCode === 0
        ? parseGitNumstat(plainNumstatRes.value.stdout)
        : []
      const fallbackBinary = plainNumstatRes._tag === 'Ok' && /^-\t-\t/m.test(plainNumstatRes.value.stdout)
      const truncated = diffTruncated || (plainNumstatRes._tag === 'Ok' && isOutputTruncated(plainNumstatRes.value))
      return ok({ diff: diffRes.value.stdout, files: fallbackFiles, hasBinaryFiles: fallbackBinary, truncated })
    }

    let collected = await collectLocalDiff(diffRange)
    if (collected._tag === 'Err' && resolvedBase && !isExplicitRange)
      collected = await collectLocalDiff(`${resolvedBase}..HEAD`)
    if (collected._tag === 'Err')
      return collected

    diffText = collected.value.diff
    files = collected.value.files
    hasBinaryFiles = collected.value.hasBinaryFiles
    if (collected.value.truncated)
      changeDataIncompleteReason = 'Local git diff output was truncated before review.'

    // If committed branch diff is empty, inspect unstaged + staged working tree diff against HEAD.
    if (diffText.trim().length === 0 && !isExplicitRange) {
      const wtCollected = await collectLocalDiff('HEAD')
      if (wtCollected._tag === 'Ok' && wtCollected.value.diff.trim().length > 0) {
        diffText = wtCollected.value.diff
        files = wtCollected.value.files
        hasBinaryFiles = wtCollected.value.hasBinaryFiles
        if (wtCollected.value.truncated)
          changeDataIncompleteReason = 'Working tree git diff output was truncated before review.'
        if (headSha && COMMIT_SHA_40_PATTERN.test(headSha))
          baseSha = headSha
        targetLabel = 'working tree'
      }
    }

    if (!targetLabel)
      targetLabel = resolvedBase ? `${resolvedBase}..HEAD` : 'HEAD'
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

  const readPolicyLayer: PolicyFileReader = async (relativePath) => {
    const res = await readBaseFile(relativePath)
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
      summary: 'No changes to review.',
      findings: [],
      blockingCount: 0,
      followUpCount: 0,
      renderedMarkdown: '',
    })
  }

  // Load daemon profile (optional, falls back cleanly to defaults).
  const profilePath = options.profilePath
    ?? env.PULLD_PROFILE
    ?? (env.XDG_CONFIG_HOME?.trim()
      ? join(env.XDG_CONFIG_HOME.trim(), 'pulld', 'profile.yaml')
      : join(env.HOME?.trim() || homedir(), '.config', 'pulld', 'profile.yaml'))
  const profile = options.profile ?? await loadDaemonProfile(profilePath).then(r => (r._tag === 'Ok' ? r.value : undefined))

  const floor = evaluateMergeRiskFloor(files, repoConfig.policy.mergeRisk, {
    ...(repoConfig.protectedPaths ? { extraProtectedPaths: repoConfig.protectedPaths } : {}),
    ...(repoConfig.policy.mergeRisk.ignorePaths ? { ignorePaths: repoConfig.policy.mergeRisk.ignorePaths } : {}),
    ...(hasBinaryFiles ? { hasBinaryFiles: true } : {}),
  })

  const rulesRes = await loadTrustedRuleContextFromReader(readBaseFile)
  if (rulesRes._tag === 'Err')
    return rulesRes
  const rules = rulesRes.value

  const effectiveEnvLicenseKey = options.licenseKey ?? env.PULLD_LICENSE_KEY
  const effectiveEnvLicensePublicKey = options.licensePublicKeyPem ?? env.PULLD_LICENSE_PUBLIC_KEY
  const privateDetails = [
    ...(profile?.privateDetails ?? []),
    cwd,
    ...(initialCwd !== cwd ? [initialCwd] : []),
    homedir(),
    ...(env.HOME?.trim() && env.HOME.trim() !== homedir() ? [env.HOME.trim()] : []),
    ...(effectiveEnvLicenseKey ? [effectiveEnvLicenseKey] : []),
    ...(repoConfig.licenseKey ? [repoConfig.licenseKey] : []),
    ...(profile?.licenseKey ? [profile.licenseKey] : []),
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
  if (credentialTouchedPaths.size > 0) {
    const omittedList = [...credentialTouchedPaths]
    changeDataIncompleteReason ??= `Credential filtering omitted ${omittedList.length} changed ${omittedList.length === 1 ? 'file' : 'files'} from review (${omittedList.slice(0, 3).join(', ')}).`
  }

  const safeDiffText = unstrippedCredentialDetected && sanitizedDiff.trim().length > 0
    ? '# Diff omitted because credential hunk filtering could not isolate all changed credential files.\n'
    : omittedPaths.length > 0 && sanitizedDiff.trim().length === 0
      ? '# Credential file hunks omitted from review diff for security.\n'
      : redactSecrets(sanitizedDiff, { privateDetails })
  const safePrTitle = prTitle !== undefined ? redactSecrets(prTitle, { privateDetails }) : undefined
  const safePrBody = prBody !== undefined ? redactSecrets(prBody, { privateDetails }) : undefined
  const safeTargetLabel = redactSecrets(targetLabel, { privateDetails })
  const safeRules = rules.map(rule => ({
    name: rule.name,
    content: redactSecrets(rule.content, { privateDetails }),
  }))

  if (safeDiffText.length > MAX_DIFF_CHARS)
    changeDataIncompleteReason ??= `Diff exceeded the ${MAX_DIFF_CHARS}-character prompt limit and was truncated.`

  const effectiveClassifierMode: ClassifierMode | undefined = repoConfig.classifierMode
    ?? (repoConfig.systemProfile !== undefined ? 'observe' : undefined)
  const classifierInstruction = effectiveClassifierMode !== undefined
    ? buildFourAxisClassifierPrompt(repoConfig.systemProfile, { mode: effectiveClassifierMode })
    : undefined

  const isLocalBranchReview = prNumber === undefined
  const driverPrNumber = prNumber ?? LOCAL_BRANCH_SYNTHETIC_PR_NUMBER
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
    diffText: safeDiffText,
  })

  // Probe OS sandbox availability BEFORE driver selection so sandbox-compatible auth checks
  // match the actual wrapped execution environment (never selecting host-only OAuth logins in bwrap).
  const bwrapAvailable = options.bwrapAvailable !== undefined
    ? options.bwrapAvailable
    : await probeBwrapAvailable()
  if (!bwrapAvailable && options.unsafeNoSandbox !== true) {
    return err({
      _tag: 'Configuration',
      message: 'Bubblewrap (bwrap) is required to isolate untrusted local reviews. Install Bubblewrap, or pass --unsafe-no-sandbox to run without OS isolation.',
    })
  }

  // Select ready local agent driver using sandbox-aware authentication probes across all providers.
  const defaultDrivers = createDefaultDrivers({
    env,
    ...(profile ? { profile } : {}),
    sandboxed: bwrapAvailable,
  })
  const drivers = options.drivers ?? (
    bwrapAvailable
      ? defaultDrivers.map(driver => withSandboxCompatibleAuthProbe(driver, env))
      : defaultDrivers
  )
  const statuses = await probeAllDrivers(drivers, options.signal)
  const requestedDriver = options.driver ?? repoConfig.agent ?? profile?.defaultAgent ?? 'auto'
  const driverOrder = profile?.driverOrder ?? ['claude', 'codex', 'opencode', 'agy', 'http']
  const selectedDriver = selectReadyDriver(drivers, statuses, requestedDriver, driverOrder)
  if (!selectedDriver) {
    const requestedStatus = requestedDriver !== 'auto'
      ? statuses.find(status => status.kind === requestedDriver)
      : undefined
    const detailSuffix = requestedStatus?.detail
      ? ` (${requestedStatus.detail})`
      : (() => {
          const sandboxHints = statuses
            .filter(status => !status.ready && status.detail && /sandbox|Bubblewrap|API_KEY/i.test(status.detail))
            .map(status => `${status.kind}: ${status.detail}`)
          return sandboxHints.length > 0 ? ` (${sandboxHints.join('; ')})` : ''
        })()
    const requestedNote = requestedDriver === 'auto'
      ? `No signed-in local agent provider found (claude, codex, or opencode)${detailSuffix}.`
      : `Requested agent provider "${requestedDriver}" is not ready${detailSuffix}.`
    return err({
      _tag: 'Configuration',
      message: `${requestedNote} Run "pulld doctor" to check local setup.`,
    })
  }

  const effectiveModel = options.model ?? repoConfig.model ?? profile?.models?.[selectedDriver.id]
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
    // Always run local reviews as untrusted (read-only tools, zero MCPs, stripped workspace, bwrap when available).
    trustTier: 'untrusted',
    prompt: reviewPrompt,
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    allowedOutputs: ['post_review'],
    limits: { timeoutSec: 300 },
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
  }

  let snapshotArchive: Buffer
  if (isLocalBranchReview && options.exec === undefined) {
    const trackedTempRoot = await mkdtemp(join(tmpdir(), 'pulld-local-tracked-'))
    const trackedStagingDir = join(trackedTempRoot, 'workspace')
    try {
      await mkdir(trackedStagingDir, { recursive: true })
      const staged = await stageTrackedLocalWorkspace({
        cwd,
        stagingDir: trackedStagingDir,
        rules: safeRules,
        exec: execFn,
      })
      if (staged._tag === 'Ok') {
        const builtSnapshot = await buildStrippedSnapshot({
          workspaceDir: trackedStagingDir,
          contextJson,
          extraFiles: { '.pulld-diff.patch': safeDiffText },
        })
        if (builtSnapshot._tag === 'Ok') {
          const touchedSet = new Set(touchedPaths.map(p => p.replace(/\\/g, '/').replace(/^\.\//, '')))
          const strippedChangedCreds = builtSnapshot.value.strippedFiles.filter(
            p => touchedSet.has(p) && isSensitiveCredentialPath(p),
          )
          if (strippedChangedCreds.length > 0) {
            changeDataIncompleteReason ??= `Credential filtering omitted ${strippedChangedCreds.length} changed ${strippedChangedCreds.length === 1 ? 'file' : 'files'} from review (${strippedChangedCreds.slice(0, 3).join(', ')}).`
          }
          snapshotArchive = builtSnapshot.value.archive
        }
        else {
          const minimal = await packMinimalStrippedArchive({ contextJson, diffText: safeDiffText, rules: safeRules })
          if (minimal._tag === 'Err')
            return minimal
          snapshotArchive = minimal.value
        }
      }
      else {
        const minimal = await packMinimalStrippedArchive({ contextJson, diffText: safeDiffText, rules: safeRules })
        if (minimal._tag === 'Err')
          return minimal
        snapshotArchive = minimal.value
      }
    }
    finally {
      await rm(trackedTempRoot, { recursive: true, force: true }).catch(() => {
        // Best-effort cleanup of tracked workspace staging dir.
      })
    }
  }
  else {
    const minimal = await packMinimalStrippedArchive({ contextJson, diffText: safeDiffText, rules: safeRules })
    if (minimal._tag === 'Err')
      return minimal
    snapshotArchive = minimal.value
  }

  const sandboxRes = await prepareJobSandbox({
    job: jobSpec,
    profile: {
      ...(profile ?? DEFAULT_DAEMON_PROFILE),
      mcps: {},
      repoMcps: {},
    },
    snapshotArchive,
    bwrapAvailable,
  })
  if (sandboxRes._tag === 'Err')
    return sandboxRes

  // Ensure zero credential files (such as *.pem, *.key, id_rsa, .env*, .npmrc) survive snapshot extraction.
  await stripSensitiveCredentialFilesFromDir(sandboxRes.value.workspaceDir)

  // Require verified OS filesystem isolation (bwrap) for untrusted local reviews unless explicitly bypassed.
  if (!sandboxRes.value.paths.wrapCommand && options.unsafeNoSandbox !== true) {
    await sandboxRes.value.cleanup().catch(() => {
      // Best-effort temp sandbox cleanup.
    })
    return err({
      _tag: 'Configuration',
      message: 'Bubblewrap (bwrap) is required to isolate untrusted local reviews. Install Bubblewrap, or pass --unsafe-no-sandbox to run without OS isolation.',
    })
  }

  // Keep provider login credentials completely outside the bwrap sandbox filesystem (matching src/daemon.ts and FORBIDDEN_HOST_SUFFIXES).
  const effectiveSandboxPaths = sandboxRes.value.paths

  const abortController = new AbortController()
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, abortController.signal])
    : abortController.signal

  const sanitizeFindings = (rawFindings: readonly ReviewFindingProposal[]): ReviewFindingProposal[] =>
    rawFindings.map(finding => ({
      ...finding,
      summary: neutralizeGitHubMarkdown(finding.summary, { mode: 'pr-body' }),
      proof: neutralizeGitHubMarkdown(finding.proof, { mode: finding.fix ? 'comment' : 'pr-body' }),
      ...(finding.fix !== undefined ? { fix: neutralizeGitHubMarkdown(finding.fix, { mode: 'pr-body' }) } : {}),
    }))

  let turnResult: Result<import('./drivers/types.ts').DriverTurnResult, TaskFailure>
  let rawPostReview: Extract<SafeOutputProposal, { type: 'post_review' }> | undefined
  let securityPassResult: Result<import('./drivers/types.ts').DriverTurnResult, TaskFailure> | undefined
  let securityPassDecision: ReturnType<typeof shouldRunDedicatedSecurityPass> | undefined
  let securityPassIncompleteReason: string | undefined

  try {
    turnResult = await selectedDriver.run({
      job: jobSpec,
      trustTier: 'untrusted',
      round: 1,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      systemPrompt: buildDriverSystemPrompt(jobSpec),
      userPrompt: reviewPrompt,
      sandbox: effectiveSandboxPaths,
      signal: effectiveSignal,
      onEvent: (event) => {
        if (event.type === 'agent.log')
          options.onLog?.(`[pulld] ${event.stream}: ${event.summary}`)
      },
    })

    if (turnResult._tag === 'Ok') {
      rawPostReview = extractStructuredPostReview(
        turnResult.value.proposals,
        turnResult.value.finalText,
        driverPrNumber,
        isLocalBranchReview,
      )

      if (rawPostReview) {
        const primaryBlocked = rawPostReview.event === 'REQUEST_CHANGES'
          || (rawPostReview.findings ?? []).some(isBlockingFinding)
        const primaryHardReject = rawPostReview.worth === 0
          || rawPostReview.value === 0
          || rawPostReview.visionFit === 'Misaligned'
          || rawPostReview.scopeFit === 'WrongPremise'

        if (!primaryBlocked && !primaryHardReject) {
          securityPassDecision = shouldRunDedicatedSecurityPass({
            reviewers: repoConfig.policy.reviewers,
            files,
            floor,
            isAutoMergeCandidate: false,
            ...(isFork ? { isExternalFork: true } : {}),
            ...(repoConfig.systemProfile ? { systemProfile: repoConfig.systemProfile } : {}),
          })
          if (securityPassDecision._tag === 'Run') {
            if (options.dedicatedSecurityPass === false) {
              securityPassIncompleteReason = `Dedicated security pass required (${securityPassDecision.reasons.join(', ')}) was skipped.`
            }
            else {
              const secPrompt = [
                securityPassDecision.prompt,
                '',
                `Emit exactly one structured \`post_review\` proposal inside a \`pulld-proposals\` JSON fence with "prNumber": ${driverPrNumber}, "event": "COMMENT" | "APPROVE" | "REQUEST_CHANGES", and "findings": [...] (empty array if no concrete security vulnerability exists).`,
                '',
                'Diff:',
                '```diff',
                safeDiffText.slice(0, MAX_DIFF_CHARS),
                '```',
              ].join('\n')
              const secJob: JobSpec = {
                ...jobSpec,
                id: `${jobSpec.id}-sec`,
                prompt: secPrompt,
              }
              securityPassResult = await selectedDriver.run({
                job: secJob,
                trustTier: 'untrusted',
                round: 2,
                ...(effectiveModel ? { model: effectiveModel } : {}),
                systemPrompt: buildDriverSystemPrompt(secJob),
                userPrompt: secPrompt,
                sandbox: effectiveSandboxPaths,
                signal: effectiveSignal,
                onEvent: (event) => {
                  if (event.type === 'agent.log')
                    options.onLog?.(`[pulld] ${event.stream}: ${event.summary}`)
                },
              })
            }
          }
        }
      }
    }
  }
  finally {
    await sandboxRes.value.cleanup().catch(() => {
      // Best-effort temp sandbox cleanup.
    })
  }

  if (turnResult._tag === 'Err') {
    if (turnResult.error._tag === 'Authorization' && sandboxRes.value.paths.wrapCommand) {
      return err({
        _tag: 'Authorization',
        message: `${turnResult.error.message} Sandboxed local reviews keep host CLI credential files outside Bubblewrap so agent tools cannot read them.`,
      })
    }
    return turnResult
  }

  // Fail closed whenever the driver fails to produce a structured post_review verdict targeting the expected PR.
  if (!rawPostReview) {
    return err({
      _tag: 'Permanent',
      message: `The agent provider did not return a structured review for PR #${driverPrNumber}. Refusing to report Ready.`,
    })
  }

  const scrubbedProposal = scrubProposal(rawPostReview, { privateDetails }) as Extract<SafeOutputProposal, { type: 'post_review' }>
  let findings: ReviewFindingProposal[] = sanitizeFindings(scrubbedProposal.findings ?? [])
  let effectiveEvent: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' = scrubbedProposal.event

  if (securityPassDecision?._tag === 'Run' && !securityPassIncompleteReason) {
    if (!securityPassResult || securityPassResult._tag === 'Err') {
      securityPassIncompleteReason = `Dedicated security pass failed (${securityPassDecision.reasons.join(', ')}).`
    }
    else {
      const rawSecReview = extractStructuredPostReview(
        securityPassResult.value.proposals,
        securityPassResult.value.finalText,
        driverPrNumber,
        isLocalBranchReview,
      )
      if (!rawSecReview) {
        securityPassIncompleteReason = `Dedicated security pass produced no valid structured findings targeting PR #${driverPrNumber} (${securityPassDecision.reasons.join(', ')}).`
      }
      else {
        const scrubbedSec = scrubProposal(rawSecReview, { privateDetails }) as Extract<SafeOutputProposal, { type: 'post_review' }>
        const secFindings = sanitizeFindings(scrubbedSec.findings ?? [])
        findings = mergeFindingsPreferringStricter(findings, secFindings).findings
        if (scrubbedSec.event === 'REQUEST_CHANGES')
          effectiveEvent = 'REQUEST_CHANGES'
      }
    }
  }

  const blockingCount = findings.filter(isBlockingFinding).length
  const followUpCount = findings.filter(isListedFollowUpFinding).length
  const advisoryRisk = hasAdvisoryFindingRisk(findings)
  const summaryNote = scrubbedProposal.body.trim()
    ? neutralizeGitHubMarkdown(scrubbedProposal.body.trim(), { mode: 'pr-body' })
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
        hasExplicitFindings: rawPostReview.findings !== undefined,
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
  let stalePrReason: string | undefined
  let livePrVerified = false
  const hasNonCiBlocker = isHardReject
    || blockingCount > 0
    || changesRequested
    || effectiveRisk._tag === 'Sensitive'
    || floor.hasProtectedPaths
    || floor.hasSensitivePaths
    || Boolean(enforceIncompleteReason)
    || Boolean(changeDataIncompleteReason)
    || Boolean(securityPassIncompleteReason)
    || hasBinaryFiles
    || effectiveRisk._tag === 'Reviewable'
    || advisoryRisk
    || isFork

  if (prNumber !== undefined && repository && headSha && baseSha && (options.post || !hasNonCiBlocker)) {
    const verifyPrRes = await safeExec(execFn, 'gh', ghApiArgs(`repos/${repository}/pulls/${prNumber}`, githubHostname), { cwd })
    if (verifyPrRes._tag === 'Err') {
      if (options.post)
        return verifyPrRes
      stalePrReason = `Could not refresh live PR #${prNumber} state before reporting Ready.`
    }
    else if (verifyPrRes.value.exitCode !== 0) {
      const detail = (verifyPrRes.value.stderr || verifyPrRes.value.stdout).trim() || `exit code ${verifyPrRes.value.exitCode}`
      if (options.post)
        return err({ _tag: 'Permanent', message: `Failed to re-verify PR #${prNumber} head commit before posting: ${detail}` })
      stalePrReason = `Could not refresh live PR #${prNumber} state before reporting Ready.`
    }
    else {
      let livePrObj: Record<string, unknown> | null = null
      try {
        livePrObj = githubObject(JSON.parse(verifyPrRes.value.stdout))
      }
      catch {
        if (options.post)
          return err({ _tag: 'Permanent', message: `gh api returned invalid JSON when re-verifying PR #${prNumber}.` })
        stalePrReason = `Live PR #${prNumber} refresh returned invalid JSON.`
      }
      if (livePrObj) {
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
          if (options.post) {
            return err({
              _tag: 'Authorization',
              message: `Refusing to post to PR #${prNumber}: the pull request is no longer open.`,
            })
          }
          stalePrReason = `PR #${prNumber} is no longer open.`
        }
        else if (liveHeadSha.toLowerCase() !== headSha.toLowerCase()) {
          if (options.post) {
            return err({
              _tag: 'Authorization',
              message: `Refusing to post stale review to PR #${prNumber}: head commit moved from ${headSha.slice(0, 7)} to ${liveHeadSha.slice(0, 7)}. Re-run pulld review.`,
            })
          }
          stalePrReason = `PR #${prNumber} head commit moved from ${headSha.slice(0, 7)} to ${liveHeadSha.slice(0, 7)} during review.`
        }
        else if (liveBaseSha.toLowerCase() !== baseSha.toLowerCase()) {
          if (options.post) {
            return err({
              _tag: 'Authorization',
              message: `Refusing to post stale review to PR #${prNumber}: base commit moved from ${baseSha.slice(0, 7)} to ${liveBaseSha.slice(0, 7)}. Re-run pulld review.`,
            })
          }
          stalePrReason = `PR #${prNumber} base commit moved from ${baseSha.slice(0, 7)} to ${liveBaseSha.slice(0, 7)} during review.`
        }
        else if (baseRef && liveBaseRef && liveBaseRef !== baseRef) {
          if (options.post) {
            return err({
              _tag: 'Authorization',
              message: `Refusing to post stale review to PR #${prNumber}: base branch changed from ${baseRef} to ${liveBaseRef}. Re-run pulld review.`,
            })
          }
          stalePrReason = `PR #${prNumber} base branch changed from ${baseRef} to ${liveBaseRef} during review.`
        }
        else if (mergeCommitSha && liveMergeSha?.toLowerCase() !== mergeCommitSha.toLowerCase()) {
          if (options.post) {
            return err({
              _tag: 'Authorization',
              message: `Refusing to post stale review to PR #${prNumber}: test-merge commit moved from ${mergeCommitSha.slice(0, 7)} to ${liveMergeSha ? liveMergeSha.slice(0, 7) : 'unavailable'}. Re-run pulld review.`,
            })
          }
          stalePrReason = `PR #${prNumber} test-merge commit moved from ${mergeCommitSha.slice(0, 7)} to ${liveMergeSha ? liveMergeSha.slice(0, 7) : 'unavailable'} during review.`
        }
        else {
          livePrVerified = true
          if (liveDraft || prDraft)
            stalePrReason = `PR #${prNumber} is still a draft.`
          else if (liveHasMergeConflicts || prHasMergeConflicts)
            stalePrReason = `PR #${prNumber} has merge conflicts.`
          if (!hasNonCiBlocker)
            ciStatus = await fetchPrCiStatusViaGh(execFn, cwd, repository, liveBaseRef || baseRef, liveHeadSha, liveMergeSha, githubHostname)
        }
      }
    }
  }

  const assessment = assessPullRequest({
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
    if (effectiveRisk._tag === 'Sensitive' || floor.hasProtectedPaths || floor.hasSensitivePaths) {
      riskFlag = {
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
        label: 'incomplete diff',
        reason: changeDataIncompleteReason,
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
    ...(profile?.licenseKey ? { profileKey: profile.licenseKey } : {}),
    ...(effectiveEnvLicensePublicKey ? { envPublicKeyPem: effectiveEnvLicensePublicKey } : {}),
  })

  const rawRenderedMarkdown = renderCanonicalReviewComment({
    ...(repository ? { repository } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseSha ? { reviewedBaseSha: baseSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    prNumber: driverPrNumber,
    findings,
    ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    ...(scrubbedProposal.valueSignals ? { valueSignals: scrubbedProposal.valueSignals } : {}),
    ...(scrubbedProposal.visionFit ? { visionFit: scrubbedProposal.visionFit } : {}),
    ...(scrubbedProposal.scopeFit ? { scopeFit: scrubbedProposal.scopeFit } : {}),
    ...(changesRequested ? { changesRequested: true } : {}),
    ...(riskFlag ? { riskFlag } : {}),
    ...(summaryNote ? { summaryNote } : {}),
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(resolvedLicense.valid ? { hideBranding: true } : {}),
    ...(resolvedLicense.valid && resolvedLicense.payload?.customFooter ? { customFooter: resolvedLicense.payload.customFooter } : {}),
    showControls: false,
    scoreBreakdown: {
      ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
      ...(resolvedValue ? { value: resolvedValue.value } : {}),
      easeFloor: effectiveFloor.easeFloor,
      risk: effectiveRisk._tag,
      ...(effectiveFloor.reasons.length > 0 ? { riskReasons: [...effectiveFloor.reasons] } : {}),
      preset: repoConfig.policy.name,
      backend: selectedDriver.id,
      ...(effectiveModel ? { model: effectiveModel } : {}),
    },
  })
  const renderedMarkdown = redactSecrets(rawRenderedMarkdown, { privateDetails })

  let postedUrl: string | undefined
  if (options.post) {
    if (prNumber === undefined) {
      return err({
        _tag: 'Configuration',
        message: '--post requires a pull request target. Pass --pr <number> or a GitHub PR URL.',
      })
    }
    if (!repository || !headSha || !baseSha || !livePrVerified) {
      return err({
        _tag: 'Configuration',
        message: 'Cannot verify pull request commit binding before posting.',
      })
    }

    const repoTarget = githubHostname ? `${githubHostname}/${repository}` : repository
    const commentArgs = ['pr', 'comment', String(prNumber), '--body-file', '-', '-R', repoTarget]
    const postRes = await safeExec(execFn, 'gh', commentArgs, { cwd, input: renderedMarkdown })
    if (postRes._tag === 'Err')
      return postRes
    if (postRes.value.exitCode !== 0) {
      const detail = (postRes.value.stderr || postRes.value.stdout).trim() || `exit code ${postRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to post review comment to PR #${prNumber}: ${detail}` })
    }
    postedUrl = postRes.value.stdout.trim() || undefined
  }

  return ok({
    status: 'reviewed',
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
    ...(riskFlag ? { riskFlag } : {}),
    summary: summaryNote,
    ...(scrubbedProposal.worth !== undefined ? { worth: scrubbedProposal.worth } : {}),
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    easeFloor: effectiveFloor.easeFloor,
    risk: effectiveRisk._tag,
    findings,
    blockingCount,
    followUpCount,
    floor: effectiveFloor,
    assessment,
    ...(turnResult.value.usage ? { usage: turnResult.value.usage } : {}),
    renderedMarkdown,
    ...(postedUrl ? { postedUrl } : {}),
    ...(resolvedLicense.valid ? { hideBranding: true } : {}),
    ...(resolvedLicense.valid && resolvedLicense.payload?.customFooter ? { customFooter: resolvedLicense.payload.customFooter } : {}),
  })
}
