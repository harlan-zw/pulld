import type { AgentDriver } from './drivers/types.ts'
import type { OnboardExecFn } from './onboard.ts'
import type { MergeRiskFloorResult, PullRequestFile } from './presets/merge-risk.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { PullRequestAssessment } from './presets/scoring.ts'
import type { DaemonProfile } from './profile.ts'
import type {
  AgentBackend,
  ConcreteAgentBackend,
  JobSpec,
  ReviewFindingProposal,
  SafeOutputProposal,
} from './protocol.ts'
import type { Result, TaskFailure, Usage } from './types.ts'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { buildDriverSystemPrompt, createDefaultDrivers, probeAllDrivers, selectReadyDriver } from './drivers/index.ts'
import { githubObject } from './github-auth.ts'
import { resolvePulldLicense } from './license.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { isPresetBucket, resolveReviewPolicy } from './presets/policy.ts'
import { assessPullRequest, isBlockingFinding, resolvePullRequestValue, sanitizeConfidence, sortReviewFindings } from './presets/scoring.ts'
import { loadDaemonProfile } from './profile.ts'
import { MAX_PROMPT_CHARS } from './protocol.ts'
import { loadRepoPulldConfig } from './repo-policy.ts'
import {
  cleanFindingSummary,
  formatAttributionFooter,
  isListedFollowUpFinding,
  plural,
  renderCanonicalReviewComment,
} from './review-format.ts'
import { err, ok } from './types.ts'

const MAX_DIFF_CHARS = 120_000
const MAX_RULE_FILE_CHARS = 4_000
const MAX_TOTAL_RULE_CHARS = 16_000
const LOCAL_EXEC_TIMEOUT_MS = 30_000
const MAX_EXEC_OUTPUT_CHARS = 512 * 1024
const TRUSTED_RULE_FILES = ['REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md'] as const

export type ParsedReviewTarget
  = | { _tag: 'LocalDiff' }
    | { _tag: 'PullRequest', prNumber: number, repository?: string }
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
  signal?: AbortSignal
  onLog?: (line: string) => void
}

export interface LocalReviewResult {
  status: 'reviewed' | 'no_changes'
  targetLabel: string
  repository?: string
  prNumber?: number
  baseRef?: string
  headSha?: string
  preset: string
  backend?: ConcreteAgentBackend
  model?: string
  verdict: 'ready' | 'review' | 'blocked' | 'dismiss' | 'no_changes'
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
}

const PR_URL_PATTERN = /^https:\/\/github\.com\/([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100})\/pull\/(\d+)(?:\/.*)?$/i
const PR_NUM_PATTERN = /^#?(\d+)$/

/** Parses an optional positional target into a local diff, PR number/URL, or git ref/range. */
export function parseReviewTarget(target: string | undefined): ParsedReviewTarget {
  const trimmed = target?.trim() ?? ''
  if (!trimmed)
    return { _tag: 'LocalDiff' }

  const urlMatch = PR_URL_PATTERN.exec(trimmed)
  if (urlMatch?.[1] && urlMatch[2]) {
    const prNumber = Number.parseInt(urlMatch[2], 10)
    if (Number.isSafeInteger(prNumber) && prNumber > 0)
      return { _tag: 'PullRequest', prNumber, repository: urlMatch[1] }
  }

  const numMatch = PR_NUM_PATTERN.exec(trimmed)
  if (numMatch?.[1]) {
    const prNumber = Number.parseInt(numMatch[1], 10)
    if (Number.isSafeInteger(prNumber) && prNumber > 0)
      return { _tag: 'PullRequest', prNumber }
  }

  return { _tag: 'GitRef', ref: trimmed }
}

/** Parses `git diff --numstat` output into structured `PullRequestFile` entries. */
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
    const isRenamed = rawPath.includes(' => ')
    // Normalize git rename format `dir/{old => new}/file.ts` or `old => new` to destination path.
    const normalizedPath = isRenamed
      ? rawPath.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1').replace(/^.* => /, '')
      : rawPath
    files.push({
      path: normalizedPath.replaceAll('//', '/'),
      status: isRenamed ? 'renamed' : 'modified',
      additions,
      deletions,
      previousFilename: null,
    })
  }
  return files
}

async function defaultLocalExec(
  command: string,
  args: readonly string[],
  options: { input?: string, cwd?: string } = {},
): Promise<{ exitCode: number, stdout: string, stderr: string }> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      rejectExec(new Error(`Command "${command}" timed out after ${LOCAL_EXEC_TIMEOUT_MS}ms.`))
    }, LOCAL_EXEC_TIMEOUT_MS)

    const finishResolve = (result: { exitCode: number, stdout: string, stderr: string }) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_EXEC_OUTPUT_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_OUTPUT_CHARS - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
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
      finishResolve({ exitCode: code ?? 1, stdout, stderr })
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
): Promise<Result<{ exitCode: number, stdout: string, stderr: string }, TaskFailure>> {
  return Promise.resolve()
    .then(() => execFn(command, args, options))
    .then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute "${command}": ${error instanceof Error ? error.message : String(error)}`,
    }))
}

async function detectOriginRepository(execFn: OnboardExecFn, cwd: string): Promise<string | undefined> {
  const res = await safeExec(execFn, 'git', ['remote', 'get-url', 'origin'], { cwd })
  if (res._tag !== 'Ok' || res.value.exitCode !== 0)
    return undefined
  const remoteUrl = res.value.stdout.trim()
  const match = /[:/]([a-z0-9][a-z0-9-]{0,38}\/[\w.-]{1,100}?)(?:\.git)?$/i.exec(remoteUrl)
  return match?.[1]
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

async function loadTrustedRuleContext(cwd: string): Promise<Array<{ name: string, content: string }>> {
  const loaded: Array<{ name: string, content: string }> = []
  let totalChars = 0
  for (const fileName of TRUSTED_RULE_FILES) {
    if (totalChars >= MAX_TOTAL_RULE_CHARS)
      break
    const content = await readFile(join(cwd, fileName), 'utf8').catch(() => '')
    const trimmed = content.trim()
    if (!trimmed)
      continue
    const remaining = MAX_TOTAL_RULE_CHARS - totalChars
    const snippet = trimmed.slice(0, Math.min(MAX_RULE_FILE_CHARS, remaining))
    loaded.push({ name: fileName, content: snippet })
    totalChars += snippet.length
  }
  return loaded
}

function buildLocalReviewPrompt(input: {
  targetLabel: string
  prNumber: number
  prTitle?: string
  prBody?: string
  preset: string
  reviewers: readonly string[]
  customPrompt?: string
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

  if (input.customPrompt) {
    sections.push('', 'Repository review instructions:', input.customPrompt)
  }

  if (input.prTitle || input.prBody) {
    sections.push('', 'Pull request context:')
    if (input.prTitle)
      sections.push(`Title: ${input.prTitle}`)
    if (input.prBody)
      sections.push(input.prBody.slice(0, 4_000))
  }

  if (input.rules.length > 0) {
    sections.push('', 'Trusted repository rule files:')
    for (const rule of input.rules)
      sections.push(`--- ${rule.name} ---\n${rule.content}`)
  }

  if (input.files.length > 0) {
    sections.push('', `Changed files (${input.files.length}):`)
    for (const file of input.files.slice(0, 100))
      sections.push(`- ${file.path} (+${file.additions} / -${file.deletions})`)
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
    review: 'Review',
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

  const lines: string[] = [
    `${verdictLabel[result.verdict]} (${result.targetLabel})${metrics.length > 0 ? ` · ${metrics.join(' · ')}` : ''}`,
    `Preset: ${result.preset}${result.backend ? ` · Driver: ${result.backend}${result.model ? ` (${result.model})` : ''}` : ''}`,
  ]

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
 * Reads `.pulld.yaml` and trusted rule files, invokes a signed-in local driver, evaluates W·C·E risk/verdict,
 * renders the canonical review summary, and optionally posts it to GitHub with `--post`.
 */
export async function runLocalReview(options: LocalReviewOptions = {}): Promise<Result<LocalReviewResult, TaskFailure>> {
  const cwd = resolve(options.cwd ?? process.cwd())
  const env = options.env ?? process.env
  const execFn = options.exec ?? defaultLocalExec

  const parsedTarget = parseReviewTarget(options.target)
  let prNumber = options.prNumber ?? (parsedTarget._tag === 'PullRequest' ? parsedTarget.prNumber : undefined)
  let repository = parsedTarget._tag === 'PullRequest' ? parsedTarget.repository : undefined
  let baseRef = options.baseRef?.trim() || (parsedTarget._tag === 'GitRef' ? parsedTarget.ref : undefined)
  let headSha: string | undefined
  let prTitle: string | undefined
  let prBody: string | undefined
  let diffText = ''
  let files: PullRequestFile[] = []
  let targetLabel = ''

  if (prNumber !== undefined) {
    const ghArgs = ['pr', 'view', String(prNumber), '--json', 'number,title,body,baseRefName,headRefOid,url,files']
    if (repository)
      ghArgs.push('-R', repository)
    const viewRes = await safeExec(execFn, 'gh', ghArgs, { cwd })
    if (viewRes._tag === 'Err')
      return viewRes
    if (viewRes.value.exitCode !== 0) {
      const detail = (viewRes.value.stderr || viewRes.value.stdout).trim() || `exit code ${viewRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to inspect PR #${prNumber} via gh: ${detail}` })
    }
    let parsedMeta: unknown
    try {
      parsedMeta = JSON.parse(viewRes.value.stdout)
    }
    catch {
      return err({ _tag: 'Permanent', message: `gh pr view returned invalid JSON for PR #${prNumber}.` })
    }
    const prObj = githubObject(parsedMeta)
    prTitle = typeof prObj?.title === 'string' ? prObj.title : undefined
    prBody = typeof prObj?.body === 'string' ? prObj.body : undefined
    baseRef = baseRef ?? (typeof prObj?.baseRefName === 'string' ? prObj.baseRefName : undefined)
    headSha = typeof prObj?.headRefOid === 'string' ? prObj.headRefOid : undefined
    if (!repository && typeof prObj?.url === 'string') {
      const urlMatch = PR_URL_PATTERN.exec(prObj.url)
      if (urlMatch?.[1])
        repository = urlMatch[1]
    }
    if (Array.isArray(prObj?.files)) {
      files = prObj.files
        .map(githubObject)
        .filter((f): f is Record<string, unknown> => f !== null && typeof f.path === 'string')
        .map(f => ({
          path: String(f.path),
          status: 'modified' as const,
          additions: typeof f.additions === 'number' ? f.additions : 0,
          deletions: typeof f.deletions === 'number' ? f.deletions : 0,
          previousFilename: null,
        }))
    }

    const diffArgs = ['pr', 'diff', String(prNumber)]
    if (repository)
      diffArgs.push('-R', repository)
    const diffRes = await safeExec(execFn, 'gh', diffArgs, { cwd })
    if (diffRes._tag === 'Err')
      return diffRes
    if (diffRes.value.exitCode !== 0) {
      const detail = (diffRes.value.stderr || diffRes.value.stdout).trim() || `exit code ${diffRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to read PR #${prNumber} diff via gh: ${detail}` })
    }
    diffText = diffRes.value.stdout
    targetLabel = repository ? `${repository}#${prNumber}` : `PR #${prNumber}`
  }
  else {
    repository = await detectOriginRepository(execFn, cwd)
    const headRes = await safeExec(execFn, 'git', ['rev-parse', 'HEAD'], { cwd })
    if (headRes._tag === 'Ok' && headRes.value.exitCode === 0)
      headSha = headRes.value.stdout.trim() || undefined

    const resolvedBase = baseRef ?? await detectDefaultBaseRef(execFn, cwd)
    baseRef = resolvedBase

    const isExplicitRange = Boolean(resolvedBase && resolvedBase.includes('..'))
    const diffRange = resolvedBase
      ? (isExplicitRange ? resolvedBase : `${resolvedBase}...HEAD`)
      : 'HEAD'

    const diffArgs = ['diff', '--unified=3', diffRange]
    const diffRes = await safeExec(execFn, 'git', diffArgs, { cwd })
    if (diffRes._tag === 'Err')
      return diffRes
    if (diffRes.value.exitCode !== 0 && resolvedBase && !isExplicitRange) {
      // Fallback to two-dot diff when merge-base is unavailable (e.g. shallow clone).
      const fallbackRes = await safeExec(execFn, 'git', ['diff', '--unified=3', `${resolvedBase}..HEAD`], { cwd })
      if (fallbackRes._tag === 'Err')
        return fallbackRes
      if (fallbackRes.value.exitCode !== 0) {
        const detail = (fallbackRes.value.stderr || fallbackRes.value.stdout).trim() || `exit code ${fallbackRes.value.exitCode}`
        return err({ _tag: 'Configuration', message: `Failed to compute git diff against "${resolvedBase}": ${detail}` })
      }
      diffText = fallbackRes.value.stdout
      const numstatRes = await safeExec(execFn, 'git', ['diff', '--numstat', `${resolvedBase}..HEAD`], { cwd })
      if (numstatRes._tag === 'Ok' && numstatRes.value.exitCode === 0)
        files = parseGitNumstat(numstatRes.value.stdout)
    }
    else if (diffRes.value.exitCode !== 0) {
      const detail = (diffRes.value.stderr || diffRes.value.stdout).trim() || `exit code ${diffRes.value.exitCode}`
      return err({ _tag: 'Configuration', message: `Failed to compute git diff: ${detail}` })
    }
    else {
      diffText = diffRes.value.stdout
      const numstatRes = await safeExec(execFn, 'git', ['diff', '--numstat', diffRange], { cwd })
      if (numstatRes._tag === 'Ok' && numstatRes.value.exitCode === 0)
        files = parseGitNumstat(numstatRes.value.stdout)
    }

    // If committed branch diff is empty, inspect unstaged + staged working tree diff against HEAD.
    if (diffText.trim().length === 0 && !isExplicitRange) {
      const wtDiff = await safeExec(execFn, 'git', ['diff', '--unified=3', 'HEAD'], { cwd })
      if (wtDiff._tag === 'Ok' && wtDiff.value.exitCode === 0 && wtDiff.value.stdout.trim().length > 0) {
        diffText = wtDiff.value.stdout
        const wtNumstat = await safeExec(execFn, 'git', ['diff', '--numstat', 'HEAD'], { cwd })
        if (wtNumstat._tag === 'Ok' && wtNumstat.value.exitCode === 0)
          files = parseGitNumstat(wtNumstat.value.stdout)
        targetLabel = 'working tree'
      }
    }

    if (!targetLabel)
      targetLabel = resolvedBase ? `${resolvedBase}..HEAD` : 'HEAD'
  }

  // Load repository policy and optional preset override.
  const configRes = await loadRepoPulldConfig(cwd)
  if (configRes._tag === 'Err')
    return configRes
  let repoConfig = configRes.value
  if (options.preset) {
    const trimmedPreset = options.preset.trim()
    if (!isPresetBucket(trimmedPreset))
      return err({ _tag: 'Configuration', message: `Unsupported preset "${options.preset}". Expected one of: strict, balanced, frugal, rapid.` })
    const policyRes = resolveReviewPolicy({ preset: trimmedPreset })
    if (policyRes._tag === 'Err')
      return policyRes
    repoConfig = { ...repoConfig, policy: policyRes.value }
  }

  if (diffText.trim().length === 0) {
    return ok({
      status: 'no_changes',
      targetLabel,
      ...(repository ? { repository } : {}),
      ...(prNumber !== undefined ? { prNumber } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(headSha ? { headSha } : {}),
      preset: repoConfig.policy.name,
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
  })

  const rules = await loadTrustedRuleContext(cwd)
  const effectivePrNum = prNumber ?? 0
  const reviewPrompt = buildLocalReviewPrompt({
    targetLabel,
    prNumber: effectivePrNum,
    ...(prTitle ? { prTitle } : {}),
    ...(prBody ? { prBody } : {}),
    preset: repoConfig.policy.name,
    reviewers: repoConfig.policy.reviewers,
    ...(repoConfig.reviewPrompt ? { customPrompt: repoConfig.reviewPrompt } : {}),
    floor,
    rules,
    files,
    diffText,
  })

  // Select ready local agent driver.
  const drivers = options.drivers ?? createDefaultDrivers({ env })
  const statuses = await probeAllDrivers(drivers, options.signal)
  const requestedDriver = options.driver ?? repoConfig.agent ?? profile?.defaultAgent ?? 'auto'
  const driverOrder = profile?.driverOrder ?? ['claude', 'codex', 'opencode', 'agy']
  const selectedDriver = selectReadyDriver(drivers, statuses, requestedDriver, driverOrder)
  if (!selectedDriver) {
    const requestedNote = requestedDriver === 'auto'
      ? 'No signed-in local agent CLI found (claude, codex, or opencode).'
      : `Requested driver "${requestedDriver}" is not installed or signed in.`
    return err({
      _tag: 'Configuration',
      message: `${requestedNote} Run "pulld doctor" to inspect local setup.`,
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
      ...(prNumber !== undefined ? { prNumber } : {}),
    },
    trigger: 'pr_review',
    trustTier: 'trusted',
    prompt: reviewPrompt,
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    allowedOutputs: ['post_review'],
    limits: { timeoutSec: 300 },
  }

  const agentConfigDir = join(tmpdir(), `pulld-local-review-${randomUUID().slice(0, 8)}`)
  await mkdir(agentConfigDir, { recursive: true })
  const abortController = new AbortController()
  const effectiveSignal = options.signal
    ? AbortSignal.any([options.signal, abortController.signal])
    : abortController.signal

  let turnResult: Result<import('./drivers/types.ts').DriverTurnResult, TaskFailure>
  try {
    turnResult = await selectedDriver.run({
      job: jobSpec,
      trustTier: 'trusted',
      round: 1,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      systemPrompt: buildDriverSystemPrompt(jobSpec),
      userPrompt: reviewPrompt,
      sandbox: {
        workspaceDir: cwd,
        agentConfigDir,
        mcps: {},
      },
      signal: effectiveSignal,
      onEvent: (event) => {
        if (event.type === 'agent.log')
          options.onLog?.(`[pulld] ${event.stream}: ${event.summary}`)
      },
    })
  }
  finally {
    await rm(agentConfigDir, { recursive: true, force: true }).catch(() => {
      // Temp config dir cleanup is best-effort.
    })
  }

  if (turnResult._tag === 'Err')
    return turnResult

  const postReviewProposal = turnResult.value.proposals.find(
    (proposal): proposal is Extract<SafeOutputProposal, { type: 'post_review' }> => proposal.type === 'post_review',
  )

  const findings: ReviewFindingProposal[] = postReviewProposal?.findings ? [...postReviewProposal.findings] : []
  const blockingCount = findings.filter(isBlockingFinding).length
  const followUpCount = findings.filter(isListedFollowUpFinding).length
  const summaryNote = postReviewProposal?.body?.trim() || (!postReviewProposal ? turnResult.value.finalText.trim() : '')

  const resolvedValue = postReviewProposal && (
    postReviewProposal.value !== undefined
    || postReviewProposal.valueSignals !== undefined
    || postReviewProposal.worth !== undefined
  )
    ? resolvePullRequestValue({
        ...(postReviewProposal.value !== undefined ? { value: postReviewProposal.value } : {}),
        ...(postReviewProposal.valueSignals !== undefined ? { valueSignals: postReviewProposal.valueSignals } : {}),
        ...(postReviewProposal.worth !== undefined ? { worth: postReviewProposal.worth } : {}),
        ...(postReviewProposal.visionFit !== undefined ? { visionFit: postReviewProposal.visionFit } : {}),
        ...(postReviewProposal.scopeFit !== undefined ? { scopeFit: postReviewProposal.scopeFit } : {}),
        blockingFindings: blockingCount,
      })
    : undefined

  const assessment = assessPullRequest({
    worth: postReviewProposal?.worth ?? 3,
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    ...(postReviewProposal?.valueSignals ? { valueSignals: postReviewProposal.valueSignals } : {}),
    ...(postReviewProposal?.visionFit ? { visionFit: postReviewProposal.visionFit } : {}),
    ...(postReviewProposal?.scopeFit ? { scopeFit: postReviewProposal.scopeFit } : {}),
    floor,
    findings,
    ciStatus: 'passing',
    policy: repoConfig.policy,
  })

  const isHardReject = postReviewProposal?.worth === 0
    || postReviewProposal?.value === 0
    || postReviewProposal?.visionFit === 'Misaligned'
    || postReviewProposal?.scopeFit === 'WrongPremise'

  const verdict: LocalReviewResult['verdict'] = isHardReject
    ? 'dismiss'
    : blockingCount > 0 || postReviewProposal?.event === 'REQUEST_CHANGES'
      ? 'blocked'
      : floor.risk._tag !== 'Contained'
        ? 'review'
        : 'ready'

  const effectiveEnvLicenseKey = options.licenseKey ?? env.PULLD_LICENSE_KEY
  const resolvedLicense = resolvePulldLicense({
    ...(effectiveEnvLicenseKey ? { envKey: effectiveEnvLicenseKey } : {}),
    ...(repoConfig.licenseKey ? { repoConfigKey: repoConfig.licenseKey } : {}),
    ...(profile?.licenseKey ? { profileKey: profile.licenseKey } : {}),
    ...(options.licensePublicKeyPem ? { publicKeyPem: options.licensePublicKeyPem } : {}),
  })

  const renderedMarkdown = renderCanonicalReviewComment({
    ...(repository ? { repository } : {}),
    ...(headSha ? { headSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    prNumber: effectivePrNum,
    findings,
    ...(postReviewProposal?.worth !== undefined ? { worth: postReviewProposal.worth } : {}),
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    ...(postReviewProposal?.valueSignals ? { valueSignals: postReviewProposal.valueSignals } : {}),
    ...(postReviewProposal?.visionFit ? { visionFit: postReviewProposal.visionFit } : {}),
    ...(postReviewProposal?.scopeFit ? { scopeFit: postReviewProposal.scopeFit } : {}),
    ...(summaryNote ? { summaryNote } : {}),
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(resolvedLicense.valid ? { hideBranding: true } : {}),
    ...(resolvedLicense.valid && resolvedLicense.payload?.customFooter ? { customFooter: resolvedLicense.payload.customFooter } : {}),
    showControls: false,
    scoreBreakdown: {
      ...(postReviewProposal?.worth !== undefined ? { worth: postReviewProposal.worth } : {}),
      ...(resolvedValue ? { value: resolvedValue.value } : {}),
      easeFloor: floor.easeFloor,
      risk: floor.risk._tag,
      ...(floor.reasons.length > 0 ? { riskReasons: [...floor.reasons] } : {}),
      preset: repoConfig.policy.name,
      backend: selectedDriver.id,
      ...(effectiveModel ? { model: effectiveModel } : {}),
    },
  })

  let postedUrl: string | undefined
  if (options.post) {
    if (prNumber === undefined) {
      const inferRes = await safeExec(execFn, 'gh', ['pr', 'view', '--json', 'number'], { cwd })
      if (inferRes._tag === 'Ok' && inferRes.value.exitCode === 0) {
        try {
          const obj = githubObject(JSON.parse(inferRes.value.stdout))
          if (typeof obj?.number === 'number' && Number.isSafeInteger(obj.number) && obj.number > 0)
            prNumber = obj.number
        }
        catch {
          // Handled by missing prNumber check below.
        }
      }
    }
    if (prNumber === undefined) {
      return err({
        _tag: 'Configuration',
        message: '--post requires a pull request (--pr <number>, PR URL target, or an open PR for the current branch).',
      })
    }
    const commentArgs = ['pr', 'comment', String(prNumber), '--body-file', '-']
    if (repository)
      commentArgs.push('-R', repository)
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
    ...(headSha ? { headSha } : {}),
    preset: repoConfig.policy.name,
    backend: selectedDriver.id,
    ...(effectiveModel ? { model: effectiveModel } : {}),
    verdict,
    summary: summaryNote,
    ...(postReviewProposal?.worth !== undefined ? { worth: postReviewProposal.worth } : {}),
    ...(resolvedValue ? { value: resolvedValue.value } : {}),
    easeFloor: floor.easeFloor,
    risk: floor.risk._tag,
    findings,
    blockingCount,
    followUpCount,
    floor,
    assessment,
    ...(turnResult.value.usage ? { usage: turnResult.value.usage } : {}),
    renderedMarkdown,
    ...(postedUrl ? { postedUrl } : {}),
  })
}
