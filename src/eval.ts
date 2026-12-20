import type { GitHubAppAuth } from './github-auth.ts'
import type { PullRequestFile } from './presets/merge-risk.ts'
import type { TrustedStateAuthorOptions } from './publisher/types.ts'
import type { RepoPulldConfig } from './repo-policy.ts'
import type { Result, TaskFailure } from './types.ts'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { githubObject, parseRepositoryName } from './github-auth.ts'
import { createGitHubRestHelper, mapGitHubPullRequestFiles } from './github.ts'
import { linkMergedChanges } from './outcomes.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { isTrustedStateAuthor } from './publisher/types.ts'
import { defaultRepoPulldConfig } from './repo-policy.ts'
import { extractDismissedFingerprints } from './review-format.ts'
import { err, isPlainObject, ok } from './types.ts'

export type EvalFixtureLabel = 'reverted' | 'fix_forward' | 'incident' | 'clean'

export interface EvalFixture {
  id: string
  repo: string
  prNumber: number
  title: string
  body?: string
  baseSha: string
  headSha: string
  mergedAt: string
  files: PullRequestFile[]
  diff?: string
  label: EvalFixtureLabel
  linkedTargetPr?: number
  notes?: string
  /** Trusted dismissed finding fingerprints recorded on this PR via Pulld interactive controls. */
  dismissedFingerprints?: string[]
  /** True when PR comment pagination stopped early or failed while harvesting dismissals. */
  dismissalsIncomplete?: boolean
}

export interface EvalReplayCaseResult {
  fixtureId: string
  repo: string
  prNumber: number
  label: EvalFixtureLabel
  /** True when the evaluated reviewer/classifier flagged or held the PR for human review. */
  flagged: boolean
  /** True when the evaluated reviewer/classifier allowed 0-human auto-merge (`Contained`). */
  allowedZeroHuman: boolean
  blockingFindings: number
  reason: string
}

export interface EvalBaseline {
  incidentRecall: number
  cleanNoiseRate: number
  zeroHumanPrecision: number
}

export interface EvalSummary {
  totalCases: number
  bugCases: number
  cleanCases: number
  bugsCaught: number
  bugsMissed: number
  cleanFlagged: number
  cleanAllowedZeroHuman: number
  /** Share of real bug/revert/fix-forward cases caught (0..1; null when 0 bug cases). */
  incidentRecall: number | null
  /** Share of clean PRs falsely flagged as blocking/high-risk (0..1; null when 0 clean cases). */
  cleanNoiseRate: number | null
  /** Share of zero-human auto-merged PRs that were actually clean (0..1; null when 0 zero-human cases). */
  zeroHumanPrecision: number | null
  baselineDiff?: {
    regressed: boolean
    insufficient: Array<keyof EvalBaseline>
    recallDelta: number | null
    noiseDelta: number | null
    precisionDelta: number | null
    reasons: string[]
  }
  results: EvalReplayCaseResult[]
}

export interface CollectEvalFixturesOptions {
  repo: string
  limit?: number
  cleanSample?: number
  outFile?: string
  /** Harvest trusted `pulld:dismissed:<fingerprint>` markers from PR comments (default true). */
  includeDismissals?: boolean
  trustOptions?: TrustedStateAuthorOptions
  token?: string
  appAuth?: GitHubAppAuth
  githubApiUrl?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface CollectEvalFixturesResult {
  repo: string
  outFile: string
  totalScanned: number
  fixtures: EvalFixture[]
  counts: Record<EvalFixtureLabel, number>
  dismissedFindings?: number
  /** True when comment harvesting failed or hit the pagination ceiling for one or more PRs. */
  dismissalsIncomplete?: boolean
  /** PR numbers whose dismissal comment scan was incomplete. */
  incompleteDismissalPrs?: number[]
}

export interface RunEvalReplayOptions {
  fixtures: readonly EvalFixture[]
  config?: RepoPulldConfig
  baseline?: Partial<EvalBaseline>
  /** Optional custom evaluator (for live LLM driver replay); defaults to deterministic policy/floor replay. */
  evaluateCase?: (fixture: EvalFixture, config: RepoPulldConfig) => Promise<EvalReplayCaseResult> | EvalReplayCaseResult
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

export function defaultEvalFixturePath(repo: string, homeDir = homedir()): string {
  const safeRepo = repo.trim().replaceAll('/', '__').replace(/[^\w.-]/g, '_')
  return join(homeDir, '.local', 'share', 'pulld', 'evals', `${safeRepo}.jsonl`)
}

export function serializeEvalFixturesJsonl(fixtures: readonly EvalFixture[]): string {
  return fixtures.map(fixture => JSON.stringify(fixture)).join('\n') + (fixtures.length > 0 ? '\n' : '')
}

export function parseEvalFixturesJsonl(content: string): Result<EvalFixture[], TaskFailure> {
  const fixtures: EvalFixture[] = []
  const lines = content.split(/\r?\n/)
  const validLabels = new Set<EvalFixtureLabel>(['reverted', 'fix_forward', 'incident', 'clean'])

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed)
      continue
    let raw: unknown
    try {
      raw = JSON.parse(trimmed)
    }
    catch {
      return err({ _tag: 'Configuration', message: `Invalid JSON in eval fixture line ${i + 1}.` })
    }
    if (!isPlainObject(raw) || typeof raw.id !== 'string' || typeof raw.repo !== 'string' || typeof raw.prNumber !== 'number' || typeof raw.title !== 'string' || typeof raw.label !== 'string' || !validLabels.has(raw.label as EvalFixtureLabel) || !Array.isArray(raw.files)) {
      return err({ _tag: 'Configuration', message: `Malformed eval fixture at line ${i + 1}.` })
    }
    fixtures.push({
      id: raw.id,
      repo: raw.repo,
      prNumber: raw.prNumber,
      title: raw.title,
      ...(typeof raw.body === 'string' ? { body: raw.body } : {}),
      baseSha: typeof raw.baseSha === 'string' ? raw.baseSha : '',
      headSha: typeof raw.headSha === 'string' ? raw.headSha : '',
      mergedAt: typeof raw.mergedAt === 'string' ? raw.mergedAt : '',
      files: raw.files as PullRequestFile[],
      ...(typeof raw.diff === 'string' ? { diff: raw.diff } : {}),
      label: raw.label as EvalFixtureLabel,
      ...(typeof raw.linkedTargetPr === 'number' ? { linkedTargetPr: raw.linkedTargetPr } : {}),
      ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
      ...(Array.isArray(raw.dismissedFingerprints)
        ? {
            dismissedFingerprints: raw.dismissedFingerprints.filter(
              (fp): fp is string => typeof fp === 'string' && /^[a-f\d]{64}$/i.test(fp),
            ),
          }
        : {}),
      ...(raw.dismissalsIncomplete === true ? { dismissalsIncomplete: true } : {}),
    })
  }
  return ok(fixtures)
}

export async function loadEvalFixturesFromFile(filePath: string): Promise<Result<EvalFixture[], TaskFailure>> {
  const resolved = resolve(filePath)
  const content = await readFile(resolved, 'utf8').then(ok, () =>
    err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read eval fixtures file ${resolved}.` }))
  if (content._tag === 'Err')
    return content
  return parseEvalFixturesJsonl(content.value)
}

/**
 * Pulls historic merged PRs from GitHub, labels reverted targets, fix-forward targets,
 * and a clean baseline sample, fetches changed file metadata, and saves JSONL fixtures.
 */
export async function collectEvalFixturesFromGitHub(
  options: CollectEvalFixturesOptions,
): Promise<Result<CollectEvalFixturesResult, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repo)
  if (parsedRepo._tag === 'Err')
    return parsedRepo

  const limit = Math.max(10, Math.min(200, options.limit ?? 80))
  const cleanSample = Math.max(0, Math.min(100, options.cleanSample ?? 20))
  const outFile = options.outFile ? resolve(options.outFile) : defaultEvalFixturePath(options.repo)

  const github = createGitHubRestHelper({
    ...(options.token ? { token: options.token } : {}),
    ...(options.appAuth ? { appAuth: options.appAuth } : {}),
    apiUrl: (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, ''),
    fetch: options.fetch ?? globalThis.fetch,
  })
  const repoPath = `/repos/${parsedRepo.value.owner}/${parsedRepo.value.name}`

  const mergedPrs: Array<{
    number: number
    title: string
    body: string
    baseSha: string
    headSha: string
    mergeCommitSha: string
    mergedMs: number
    mergedAt: string
  }> = []
  const seen = new Set<number>()

  const perPage = Math.min(100, limit)
  const maxPages = Math.ceil(limit / perPage)
  for (let page = 1; page <= maxPages; page++) {
    const res = await github.request('read', `${repoPath}/pulls?state=closed&sort=updated&direction=desc&per_page=${perPage}&page=${page}`, {
      signal: options.signal,
    })
    if (res._tag === 'Err')
      return res
    const items = Array.isArray(res.value.data) ? res.value.data : []
    if (items.length === 0)
      break
    for (const raw of items) {
      const pr = githubObject(raw)
      if (!pr || typeof pr.merged_at !== 'string' || !pr.merged_at || typeof pr.number !== 'number' || typeof pr.title !== 'string')
        continue
      const mergedMs = Date.parse(pr.merged_at)
      if (!Number.isFinite(mergedMs) || seen.has(pr.number))
        continue
      seen.add(pr.number)
      const baseObj = githubObject(pr.base)
      const headObj = githubObject(pr.head)
      mergedPrs.push({
        number: pr.number,
        title: pr.title,
        body: typeof pr.body === 'string' ? pr.body : '',
        baseSha: typeof baseObj?.sha === 'string' ? baseObj.sha : '',
        headSha: typeof headObj?.sha === 'string' ? headObj.sha.trim().toLowerCase() : '',
        mergeCommitSha: typeof pr.merge_commit_sha === 'string' ? pr.merge_commit_sha.trim().toLowerCase() : '',
        mergedMs,
        mergedAt: pr.merged_at,
      })
      if (mergedPrs.length >= limit)
        break
    }
    if (mergedPrs.length >= limit || items.length < perPage)
      break
  }

  const { revertedTargets, fixForwardTargets, remedialPrNumbers } = linkMergedChanges(options.repo, mergedPrs)
  const byNumber = new Map(mergedPrs.map(pr => [pr.number, pr]))
  const selected: Array<{ pr: typeof mergedPrs[number], label: EvalFixtureLabel, linkedTargetPr?: number, notes?: string }> = []
  const selectedNumbers = new Set<number>()

  for (const [targetNumber, revertPrNumber] of revertedTargets) {
    const pr = byNumber.get(targetNumber)
    if (!pr || selectedNumbers.has(pr.number))
      continue
    selectedNumbers.add(pr.number)
    selected.push({ pr, label: 'reverted', linkedTargetPr: revertPrNumber, notes: `Reverted by #${revertPrNumber}` })
  }

  for (const [targetNumber, fixPrNumber] of fixForwardTargets) {
    const pr = byNumber.get(targetNumber)
    if (!pr || selectedNumbers.has(pr.number))
      continue
    selectedNumbers.add(pr.number)
    selected.push({ pr, label: 'fix_forward', linkedTargetPr: fixPrNumber, notes: `Fixed forward by #${fixPrNumber}` })
  }

  let cleanAdded = 0
  for (const pr of mergedPrs) {
    if (cleanAdded >= cleanSample)
      break
    if (selectedNumbers.has(pr.number) || remedialPrNumbers.has(pr.number))
      continue
    selectedNumbers.add(pr.number)
    selected.push({ pr, label: 'clean' })
    cleanAdded++
  }

  const fixtures: EvalFixture[] = []
  const counts: Record<EvalFixtureLabel, number> = { reverted: 0, fix_forward: 0, incident: 0, clean: 0 }
  const includeDismissals = options.includeDismissals !== false
  const derivedAppId = options.appAuth ? Number(options.appAuth.appId) : Number.NaN
  const effectiveTrustOptions: TrustedStateAuthorOptions | undefined
    = (options.trustOptions || (Number.isSafeInteger(derivedAppId) && derivedAppId > 0))
      ? {
          ...(Number.isSafeInteger(derivedAppId) && derivedAppId > 0 ? { appId: derivedAppId } : {}),
          ...options.trustOptions,
        }
      : undefined
  const maxCommentPages = 20
  let dismissedFindings = 0
  const incompleteDismissalPrs: number[] = []

  for (const entry of selected) {
    const filesRes = await github.paginate('read', `${repoPath}/pulls/${entry.pr.number}/files?per_page=100`, {
      maxPages: 30,
      requireArray: true,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    if (filesRes._tag === 'Err')
      return filesRes
    const { items, truncated } = filesRes.value
    if (truncated || items.length >= 3000)
      return err({ _tag: 'Capacity', message: `Cannot collect PR #${entry.pr.number}. GitHub may have omitted changed files.` })
    const files = mapGitHubPullRequestFiles(items)
    if (files.length !== items.length)
      return err({ _tag: 'Permanent', message: `GitHub returned an invalid file list for PR #${entry.pr.number}.` })

    let dismissedFingerprints: string[] = []
    let prDismissalsIncomplete = false
    if (includeDismissals) {
      const trustedBodies: string[] = []
      for (let commentPage = 1; commentPage <= maxCommentPages; commentPage++) {
        const commentsRes = await github.request(
          'read',
          `${repoPath}/issues/${entry.pr.number}/comments?per_page=100&page=${commentPage}`,
          { signal: options.signal },
        )
        if (commentsRes._tag === 'Err' || !Array.isArray(commentsRes.value.data)) {
          prDismissalsIncomplete = true
          break
        }
        const pageComments = commentsRes.value.data
        for (const rawComment of pageComments) {
          const comment = githubObject(rawComment)
          if (!comment || typeof comment.body !== 'string')
            continue
          if (!isTrustedStateAuthor(comment, effectiveTrustOptions))
            continue
          trustedBodies.push(comment.body)
        }
        if (pageComments.length < 100)
          break
        if (commentPage === maxCommentPages)
          prDismissalsIncomplete = true
      }
      dismissedFingerprints = [...extractDismissedFingerprints(trustedBodies)].sort()
      dismissedFindings += dismissedFingerprints.length
      if (prDismissalsIncomplete)
        incompleteDismissalPrs.push(entry.pr.number)
    }

    counts[entry.label]++
    fixtures.push({
      id: `${options.repo}#${entry.pr.number}`,
      repo: options.repo,
      prNumber: entry.pr.number,
      title: entry.pr.title,
      ...(entry.pr.body ? { body: entry.pr.body.slice(0, 4_000) } : {}),
      baseSha: entry.pr.baseSha,
      headSha: entry.pr.headSha,
      mergedAt: entry.pr.mergedAt,
      files,
      label: entry.label,
      ...(entry.linkedTargetPr !== undefined ? { linkedTargetPr: entry.linkedTargetPr } : {}),
      ...(entry.notes ? { notes: entry.notes } : {}),
      ...(dismissedFingerprints.length > 0 ? { dismissedFingerprints } : {}),
      ...(prDismissalsIncomplete ? { dismissalsIncomplete: true } : {}),
    })
  }

  const writeRes = await mkdir(dirname(outFile), { recursive: true })
    .then(() => writeFile(outFile, serializeEvalFixturesJsonl(fixtures), 'utf8'))
    .then(() => ok(undefined), (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Cannot write eval fixtures to ${outFile}: ${error instanceof Error ? error.message : String(error)}.`,
    }))
  if (writeRes._tag === 'Err')
    return writeRes

  return ok({
    repo: options.repo,
    outFile,
    totalScanned: mergedPrs.length,
    fixtures,
    counts,
    dismissedFindings,
    ...(incompleteDismissalPrs.length > 0
      ? { dismissalsIncomplete: true, incompleteDismissalPrs }
      : {}),
  })
}

/** Pure scorer computing incident recall, clean-PR noise rate, zero-human precision, and baseline drift. */
export function scoreEvalReplay(
  results: readonly EvalReplayCaseResult[],
  baseline?: Partial<EvalBaseline>,
): EvalSummary {
  let bugCases = 0
  let cleanCases = 0
  let bugsCaught = 0
  let cleanFlagged = 0
  let zeroHumanTotal = 0
  let zeroHumanClean = 0

  for (const result of results) {
    const isBug = result.label !== 'clean'
    if (isBug) {
      bugCases++
      if (result.flagged)
        bugsCaught++
    }
    else {
      cleanCases++
      if (result.flagged)
        cleanFlagged++
    }

    if (result.allowedZeroHuman) {
      zeroHumanTotal++
      if (!isBug)
        zeroHumanClean++
    }
  }

  const incidentRecall = bugCases > 0 ? bugsCaught / bugCases : null
  const cleanNoiseRate = cleanCases > 0 ? cleanFlagged / cleanCases : null
  const zeroHumanPrecision = zeroHumanTotal > 0 ? zeroHumanClean / zeroHumanTotal : null

  let baselineDiff: EvalSummary['baselineDiff']
  if (baseline) {
    const insufficient: Array<keyof EvalBaseline> = []
    function delta(metric: keyof EvalBaseline, value: number | null) {
      const target = baseline?.[metric]
      if (target === undefined)
        return null
      if (value === null) {
        insufficient.push(metric)
        return null
      }
      return value - target
    }
    const recallDelta = delta('incidentRecall', incidentRecall)
    const noiseDelta = delta('cleanNoiseRate', cleanNoiseRate)
    const precisionDelta = delta('zeroHumanPrecision', zeroHumanPrecision)
    const reasons: string[] = []
    // Binary subtraction can push an exact boundary past the tolerance (0.2 - 0.15 > 0.05).
    if (recallDelta !== null && recallDelta < -0.02 - Number.EPSILON)
      reasons.push(`The incident flag rate fell ${round3(-recallDelta * 100)} percentage points below baseline.`)
    if (noiseDelta !== null && noiseDelta > 0.05 + Number.EPSILON)
      reasons.push(`The clean PR flag rate rose ${round3(noiseDelta * 100)} percentage points above baseline.`)
    if (precisionDelta !== null && precisionDelta < 0) {
      const points = round3(-precisionDelta * 100)
      reasons.push(`The clean share of allowed cases fell ${points || 'less than 0.001'} percentage points below baseline.`)
    }
    baselineDiff = {
      regressed: reasons.length > 0,
      insufficient,
      recallDelta,
      noiseDelta,
      precisionDelta,
      reasons,
    }
  }

  return {
    totalCases: results.length,
    bugCases,
    cleanCases,
    bugsCaught,
    bugsMissed: bugCases - bugsCaught,
    cleanFlagged,
    cleanAllowedZeroHuman: zeroHumanClean,
    incidentRecall: incidentRecall === null ? null : round3(incidentRecall),
    cleanNoiseRate: cleanNoiseRate === null ? null : round3(cleanNoiseRate),
    zeroHumanPrecision: zeroHumanPrecision === null ? null : round3(zeroHumanPrecision),
    ...(baselineDiff ? { baselineDiff } : {}),
    results: [...results],
  }
}

/** Default deterministic policy/risk-floor evaluator for zero-token offline replay. */
export function evaluateFixtureWithPolicy(
  fixture: EvalFixture,
  config: RepoPulldConfig,
): EvalReplayCaseResult {
  const floor = evaluateMergeRiskFloor(fixture.files, config.policy.mergeRisk, {
    ...(config.protectedPaths ? { extraProtectedPaths: config.protectedPaths } : {}),
    ...(config.policy.mergeRisk.ignorePaths ? { ignorePaths: config.policy.mergeRisk.ignorePaths } : {}),
  })
  const allowedZeroHuman = floor.risk._tag === 'Contained' && !floor.hasProtectedPaths && !floor.hasSensitivePaths
  return {
    fixtureId: fixture.id,
    repo: fixture.repo,
    prNumber: fixture.prNumber,
    label: fixture.label,
    flagged: !allowedZeroHuman,
    allowedZeroHuman,
    blockingFindings: 0,
    reason: floor.risk._tag === 'Contained'
      ? 'MergeRiskFloor: Contained'
      : floor.risk.reason,
  }
}

/** Runs an eval replay across saved historic fixtures using either deterministic policy or a custom evaluator. */
export async function runEvalReplay(options: RunEvalReplayOptions): Promise<EvalSummary> {
  const config = options.config ?? defaultRepoPulldConfig()
  const evaluate = options.evaluateCase ?? evaluateFixtureWithPolicy
  const results: EvalReplayCaseResult[] = []
  for (const fixture of options.fixtures)
    results.push(await evaluate(fixture, config))
  return scoreEvalReplay(results, options.baseline)
}
