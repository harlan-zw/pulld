import type { GovernanceCiStatus, RequiredContextsRead } from './action/router.ts'
import type { CodeownersRule } from './codeowners.ts'
import type { GitHubAppAuth } from './github-auth.ts'
import type { CircuitBreakerPolicy, CircuitBreakerStatus, DxFunnelMetrics, OutcomeRecord } from './outcomes.ts'
import type { EaseTier } from './presets/merge-risk.ts'
import type { CiEvidenceStatus, WorthTier } from './presets/scoring.ts'
import type { TrustedStateAuthorOptions } from './publisher.ts'
import type { NeedsYouPullRequestInput, RepoPulldConfig } from './repo-policy.ts'
import type { Result, TaskFailure } from './types.ts'
import { Buffer } from 'node:buffer'
import { fetchHeadCiStatus, fetchRequiredContexts } from './action/state.ts'
import { matchCodeownersForPaths, parseCodeowners } from './codeowners.ts'
import {
  createGitHubAppAuth,
  githubId,
  githubObject,
  parseRepositoryName,
} from './github-auth.ts'
import { createGitHubRestHelper, mapGitHubPullRequestFiles } from './github.ts'
import { applyOrgPulldPolicy, fetchOrgDefaultPulldConfig } from './org-policy.ts'
import {
  collectGitHubOutcomeRecords,
  computeDxFunnelMetrics,
  evaluateOutcomeCircuitBreaker,
  formatOutcomeSummaryMarker,
  renderOutcomeHealthSection,
} from './outcomes.ts'
import { evaluateMergeRiskFloor } from './presets/merge-risk.ts'
import { assessPullRequest, sanitizeValue, valueToWorth } from './presets/scoring.ts'
import {
  isTrustedBotAuthor,
  isTrustedStateAuthor,
  MAX_STATE_ISSUE_PAGES,
} from './publisher.ts'
import {
  defaultRepoPulldConfig,
  FLEET_NEEDS_YOU_MARKER,
  parseRepoPulldConfigYaml,
  renderFleetNeedsYouDigest,
} from './repo-policy.ts'
import { extractStatusHeadline, formatOverviewMarker } from './review-format.ts'
import { err, ok } from './types.ts'

const LEGACY_FLEET_DIGEST_MARKER = '<!-- pulld:state:fleet-digest -->'
const FLEET_OWNER_DIGEST_MARKER_PREFIX = '<!-- pulld:state:fleet-needs-you:owner:'
const FLEET_DIGEST_ISSUE_TITLE = 'Pulld Fleet Digest: Needs you'

function formatOwnerDigestMarker(normalizedOwner: string): string {
  // Lossless, bijective encoding safe inside HTML comments (never emits `--` or `>`).
  const encoded = encodeURIComponent(normalizedOwner).replaceAll('-', '%2D')
  return `${FLEET_OWNER_DIGEST_MARKER_PREFIX}${encoded} -->`
}
const STATE_MARKER_PREFIX = '<!-- pulld:state:'
const DIGEST_CELL_MARKER_PATTERN = /<!--|-->/g
const MAX_DIGEST_CELL_CHARS = 240

export interface FleetDigestOptions {
  repos: readonly string[]
  digestRepo?: string
  dryRun?: boolean
  token?: string
  appAuth?: GitHubAppAuth
  appId?: number
  appPrivateKey?: string
  actorLogin?: string
  githubApiUrl?: string
  updatedAt?: string
  outcomes?: readonly OutcomeRecord[]
  /** When true and `outcomes` is not supplied, collect merged PR outcomes live from GitHub across `repos`. */
  collectOutcomes?: boolean
  /** Rolling window in days for live outcome collection (default 30). */
  outcomeWindowDays?: number
  /** Maximum paginated closed-PR pages fetched per repository during outcome collection (1..10, default 5). */
  outcomeMaxPages?: number
  circuitBreakerPolicy?: Partial<CircuitBreakerPolicy>
  /** When true, load optional `<owner>/.github/.pulld.yaml` org defaults monotonically above each repo `.pulld.yaml`. */
  inheritOrgPolicy?: boolean
  /** When true (or when `ownerFilter` is set), load repository CODEOWNERS and group Needs-you PRs by owner. */
  includeCodeowners?: boolean
  /** Optional CODEOWNERS handle filter (e.g. `@org/team` or `@alice`) to scope the Needs-you list. */
  ownerFilter?: string
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

export interface FleetTrackingIssue {
  repo: string
  number: number
  title: string
  url: string
  updatedAt: string
}

export interface FleetDigestResult {
  body: string
  needsYouPrs: NeedsYouPullRequestInput[]
  /** Resolved CODEOWNERS handles keyed by `owner/repo#prNumber` when CODEOWNERS rules matched. */
  prOwners?: Record<string, string[]>
  trackingIssues: FleetTrackingIssue[]
  warnings: string[]
  dxFunnel?: DxFunnelMetrics
  circuitBreaker?: CircuitBreakerStatus
  issueNumber?: number
  issueUrl?: string
  action: 'created' | 'updated' | 'dry_run'
}

function fleetCiStatus(status: GovernanceCiStatus): CiEvidenceStatus {
  if (status === 'passed')
    return 'passing'
  return status === 'failed' ? 'failing' : 'pending'
}

export function parseFleetReposList(raw: string | readonly string[] | undefined): string[] {
  if (!raw)
    return []
  const entries = Array.isArray(raw) ? raw : [raw]
  const seen = new Set<string>()
  const out: string[] = []
  for (const entry of entries) {
    for (const part of entry.split(/[\r\n,]/)) {
      const trimmed = part.trim()
      if (!trimmed || trimmed.startsWith('#'))
        continue
      const key = trimmed.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        out.push(trimmed)
      }
    }
  }
  return out
}

function cleanDigestCell(value: string): string {
  return value
    .replaceAll(DIGEST_CELL_MARKER_PATTERN, ' ')
    // eslint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001F\u007F]/g, ' ')
    .replaceAll('|', '\\|')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_DIGEST_CELL_CHARS)
}

function cleanDigestCodeSpan(value: string): string {
  return cleanDigestCell(value).replaceAll('`', '')
}

function isSafeHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  }
  catch {
    return false
  }
}

function parseOverviewReviewComment(body: string): {
  worth: WorthTier
  value?: number
  isBlocked: boolean
  isDelicate: boolean
  isReady: boolean
  isReject: boolean
} {
  const headline = extractStatusHeadline(body) ?? ''
  const valueMatch = /\bV(\d{1,3})\b/.exec(headline) ?? /\bV(\d{1,3})\b/.exec(body)
  const parsedValue = valueMatch?.[1] !== undefined
    ? sanitizeValue(Number(valueMatch[1]))
    : undefined
  const worth: WorthTier = parsedValue !== undefined
    ? valueToWorth(parsedValue)
    : 3

  return {
    worth,
    ...(parsedValue !== undefined ? { value: parsedValue } : {}),
    isBlocked: /^(?:blocked|changes needed)\b/i.test(headline),
    isDelicate: /^delicate\b/i.test(headline),
    isReady: /^(?:ready|fast)\b/i.test(headline),
    isReject: /^(?:dismissal recommended|reject)\b/i.test(headline),
  }
}

function normalizeOwnerFilter(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase()
  if (!trimmed)
    return undefined
  if (trimmed.includes('@'))
    return trimmed
  return `@${trimmed}`
}

function renderOwnershipSection(
  needsYouPrs: readonly NeedsYouPullRequestInput[],
  prOwners: Readonly<Record<string, string[]>>,
): string | undefined {
  const byOwner = new Map<string, string[]>()
  for (const pr of needsYouPrs) {
    const key = `${pr.repo}#${pr.prNumber}`
    const owners = prOwners[key]
    if (!owners || owners.length === 0)
      continue
    const label = pr.url && isSafeHttpUrl(pr.url)
      ? `[\`${cleanDigestCodeSpan(pr.repo)}#${pr.prNumber}\`](${pr.url})`
      : `\`${cleanDigestCodeSpan(pr.repo)}#${pr.prNumber}\``
    for (const owner of owners) {
      const existing = byOwner.get(owner) ?? []
      if (!existing.includes(label)) {
        existing.push(label)
        byOwner.set(owner, existing)
      }
    }
  }
  if (byOwner.size === 0)
    return undefined
  const rows = [...byOwner.entries()]
    .sort((left, right) => right[1].length - left[1].length || left[0].localeCompare(right[0]))
    .map(([owner, refs]) => `- \`${cleanDigestCodeSpan(owner)}\`: ${refs.join(', ')}`)
  return ['### Code owners', '', ...rows].join('\n')
}

function renderFleetDigestWithExtras(
  needsYouPrs: readonly NeedsYouPullRequestInput[],
  trackingIssues: readonly FleetTrackingIssue[],
  warnings: readonly string[],
  updatedAt: string,
  outcomeHealthMarkdown?: string,
  prOwners?: Readonly<Record<string, string[]>>,
): string {
  const baseBody = renderFleetNeedsYouDigest(needsYouPrs, { updatedAt })
  const extraSections: string[] = []

  const ownershipMarkdown = prOwners ? renderOwnershipSection(needsYouPrs, prOwners) : undefined
  if (ownershipMarkdown)
    extraSections.push(ownershipMarkdown)

  if (outcomeHealthMarkdown)
    extraSections.push(outcomeHealthMarkdown)

  if (trackingIssues.length > 0) {
    const sorted = [...trackingIssues].sort((left, right) => {
      const repoCmp = left.repo.localeCompare(right.repo)
      return repoCmp !== 0 ? repoCmp : left.number - right.number
    })
    const rows = sorted.map((issue) => {
      const repoCell = `\`${cleanDigestCodeSpan(issue.repo)}\``
      const refCell = isSafeHttpUrl(issue.url)
        ? `[#${issue.number}](${issue.url})`
        : `#${issue.number}`
      const titleCell = cleanDigestCell(issue.title) || '(untitled)'
      const updatedCell = cleanDigestCell(issue.updatedAt.slice(0, 10))
      return `| ${repoCell} | ${refCell} | ${titleCell} | ${updatedCell} |`
    })
    extraSections.push([
      '### Open tracking issues',
      '',
      '| Repo | Issue | Title | Updated |',
      '| --- | --- | --- | --- |',
      ...rows,
    ].join('\n'))
  }

  if (warnings.length > 0) {
    extraSections.push([
      '### Warnings',
      '',
      ...warnings.map(warning => `- ${cleanDigestCell(warning)}`),
    ].join('\n'))
  }

  if (extraSections.length === 0)
    return baseBody

  const lines = baseBody.split('\n')
  const lastLine = lines.at(-1)
  if (lastLine && lastLine.startsWith('<sub>')) {
    const prefix = lines.slice(0, -1).join('\n').trimEnd()
    return `${prefix}\n\n${extraSections.join('\n\n')}\n\n${lastLine}`
  }
  return `${baseBody.trimEnd()}\n\n${extraSections.join('\n\n')}`
}

/**
 * Runs the zero-LLM cross-repo fleet digest, scoring open pull requests against each
 * repository's `.pulld.yaml` merge-risk policy and upserting a single pinned state issue.
 */
export async function runFleetDigest(options: FleetDigestOptions): Promise<Result<FleetDigestResult, TaskFailure>> {
  const repos = parseFleetReposList(options.repos)
  if (repos.length === 0)
    return err({ _tag: 'Configuration', message: 'At least one repository is required (--repos or PULLD_FLEET_REPOS).' })

  for (const repo of repos) {
    const parsedRepo = parseRepositoryName(repo)
    if (parsedRepo._tag === 'Err')
      return err({ _tag: 'Configuration', message: `Invalid repository "${repo}": ${parsedRepo.error.message}` })
  }

  const dryRun = options.dryRun === true
  const digestRepo = options.digestRepo?.trim() || undefined
  if (!dryRun && !digestRepo)
    return err({ _tag: 'Configuration', message: 'Digest repository is required (--digest-repo or GITHUB_REPOSITORY).' })

  let parsedDigestRepo: { owner: string, name: string } | undefined
  if (digestRepo) {
    const parsed = parseRepositoryName(digestRepo)
    if (parsed._tag === 'Err')
      return err({ _tag: 'Configuration', message: `Invalid digest repository "${digestRepo}": ${parsed.error.message}` })
    parsedDigestRepo = parsed.value
  }

  const fetchFn = options.fetch ?? globalThis.fetch
  const apiBase = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '')
  const fallbackToken = options.token?.trim() || undefined

  let appAuth = options.appAuth
  const normalizedPrivateKey = options.appPrivateKey?.trim()
    ? (!options.appPrivateKey.includes('\n') && options.appPrivateKey.includes('\\n')
        ? options.appPrivateKey.trim().replaceAll('\\n', '\n')
        : options.appPrivateKey.trim())
    : undefined

  if (!appAuth && options.appId !== undefined && normalizedPrivateKey) {
    if (!githubId(options.appId))
      return err({ _tag: 'Configuration', message: 'PULLD_APP_ID must be a positive integer.' })
    appAuth = createGitHubAppAuth({
      appId: options.appId,
      privateKey: normalizedPrivateKey,
      fetch: fetchFn,
      apiUrl: apiBase,
    })
  }

  if (!dryRun && !appAuth && !fallbackToken) {
    return err({
      _tag: 'Authorization',
      message: 'GitHub credentials are required (PULLD_APP_ID + PULLD_APP_PRIVATE_KEY, PULLD_GITHUB_TOKEN, or GITHUB_TOKEN).',
    })
  }

  const github = createGitHubRestHelper({
    ...(fallbackToken ? { token: fallbackToken } : {}),
    ...(appAuth ? { appAuth } : {}),
    apiUrl: apiBase,
    fetch: fetchFn,
    ...(options.signal ? { signal: options.signal } : {}),
    allowAnonymousRead: dryRun,
    fallbackToTokenOnReadError: true,
    missingCredentialsMessage: 'GitHub credentials are required to access GitHub API.',
  })

  let actorLogin = options.actorLogin?.trim() || undefined
  const trustAppId = appAuth?.appId ?? (options.appId !== undefined && githubId(options.appId) ? options.appId : undefined)

  if (!actorLogin && appAuth) {
    const appIdentity = await appAuth.identity(options.signal).catch(() =>
      err<TaskFailure>({ _tag: 'Transient', message: 'GitHub App identity lookup failed.' }),
    )
    if (appIdentity._tag === 'Ok') {
      const slug = appIdentity.value.slug.trim()
      if (slug.length > 0)
        actorLogin = slug.toLowerCase().endsWith('[bot]') ? slug : `${slug}[bot]`
    }
  }
  else if (!actorLogin && !appAuth && fallbackToken) {
    // Best-effort PAT actor lookup; GITHUB_TOKEN in Actions returns 403 on /user and falls back to github-actions[bot].
    const userRes = await github.request('read', '/user', { repository: null })
    if (userRes._tag === 'Ok') {
      const userObj = githubObject(userRes.value.data)
      if (typeof userObj?.login === 'string' && userObj.login.trim().length > 0)
        actorLogin = userObj.login.trim()
    }
  }

  const trustOptions: TrustedStateAuthorOptions = {
    ...(actorLogin ? { actorLogin } : {}),
    ...(trustAppId !== undefined ? { appId: trustAppId } : {}),
  }

  const needsYouPrs: NeedsYouPullRequestInput[] = []
  const prOwners: Record<string, string[]> = {}
  const trackingIssues: FleetTrackingIssue[] = []
  const warnings: string[] = []
  const normalizedOwnerFilter = normalizeOwnerFilter(options.ownerFilter)
  const shouldInheritOrgPolicy = options.inheritOrgPolicy === true
  const shouldResolveCodeowners = options.includeCodeowners === true || normalizedOwnerFilter !== undefined
  const orgPolicyByOwner = new Map<string, RepoPulldConfig | null>()

  const codeownersByRepoRef = new Map<string, CodeownersRule[]>()

  const loadRepoCodeowners = async (repoPath: string, repo: string, baseRef?: string): Promise<CodeownersRule[]> => {
    const cacheKey = `${repo.toLowerCase()}@${baseRef ?? ''}`
    const cached = codeownersByRepoRef.get(cacheKey)
    if (cached)
      return cached

    const refQuery = baseRef ? `?ref=${encodeURIComponent(baseRef)}` : ''
    for (const candidate of ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS']) {
      const res = await github.request('read', `${repoPath}/contents/${candidate}${refQuery}`, { repository: repo })
      if (res._tag === 'Ok') {
        const fileObj = githubObject(res.value.data)
        if (typeof fileObj?.content === 'string') {
          const decoded = Buffer.from(fileObj.content.replaceAll(/\s+/g, ''), 'base64').toString('utf8')
          const parsed = parseCodeowners(decoded)
          codeownersByRepoRef.set(cacheKey, parsed)
          return parsed
        }
        codeownersByRepoRef.set(cacheKey, [])
        return []
      }
      if (res.error.status === 404 || res.error.status === 403)
        continue
      warnings.push(`\`${repo}\`: failed to load ${candidate}${baseRef ? ` (${baseRef})` : ''} (${res.error.message})`)
      codeownersByRepoRef.set(cacheKey, [])
      return []
    }
    codeownersByRepoRef.set(cacheKey, [])
    return []
  }

  for (const repo of repos) {
    const parsedRepo = parseRepositoryName(repo)
    if (parsedRepo._tag === 'Err')
      continue
    const ownerLower = parsedRepo.value.owner.toLowerCase()
    if (shouldInheritOrgPolicy && !orgPolicyByOwner.has(ownerLower)) {
      const orgRes = await fetchOrgDefaultPulldConfig({
        owner: parsedRepo.value.owner,
        github,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (orgRes._tag === 'Found') {
        orgPolicyByOwner.set(ownerLower, orgRes.config)
      }
      else {
        orgPolicyByOwner.set(ownerLower, null)
        if (orgRes._tag === 'Error')
          warnings.push(`\`${orgRes.sourceRepo}\`: invalid org .pulld.yaml (${orgRes.message}); ignoring org defaults`)
      }
    }
    const orgPolicy = shouldInheritOrgPolicy ? (orgPolicyByOwner.get(ownerLower) ?? null) : null
    const repoPath = `/repos/${encodeURIComponent(parsedRepo.value.owner)}/${encodeURIComponent(parsedRepo.value.name)}`

    let repoConfig = defaultRepoPulldConfig()
    const configRes = await github.request('read', `${repoPath}/contents/.pulld.yaml`, { repository: repo })
    if (configRes._tag === 'Ok') {
      const fileObj = githubObject(configRes.value.data)
      if (typeof fileObj?.content === 'string') {
        const decoded = Buffer.from(fileObj.content.replaceAll(/\s+/g, ''), 'base64').toString('utf8')
        const parsedConfig = parseRepoPulldConfigYaml(decoded)
        if (parsedConfig._tag === 'Ok')
          repoConfig = parsedConfig.value
        else
          warnings.push(`\`${repo}\`: invalid .pulld.yaml (${parsedConfig.error.message}); using balanced defaults`)
      }
    }
    else if (configRes.error.status !== 404) {
      warnings.push(`\`${repo}\`: failed to load .pulld.yaml (${configRes.error.message}); using balanced defaults`)
    }
    repoConfig = applyOrgPulldPolicy(orgPolicy, repoConfig)

    const requiredContextsByBase = new Map<string, RequiredContextsRead>()
    const readHeadCiStatus = async (pr: Record<string, unknown>): Promise<CiEvidenceStatus> => {
      const headSha = githubObject(pr.head)?.sha
      const baseRef = githubObject(pr.base)?.ref
      if (typeof headSha !== 'string' || headSha.trim().length === 0)
        return 'pending'
      const base = typeof baseRef === 'string' ? baseRef.trim() : ''
      let requiredContexts = requiredContextsByBase.get(base)
      if (!requiredContexts) {
        requiredContexts = await fetchRequiredContexts(repoPath, base || undefined, github, repo)
        requiredContextsByBase.set(base, requiredContexts)
        if (requiredContexts._tag === 'Unknown')
          warnings.push(`\`${repo}\`: required checks unknown for base \`${base || 'unknown'}\` (${requiredContexts.reason}); CI reads as pending`)
      }
      return fleetCiStatus(await fetchHeadCiStatus(repoPath, headSha.trim(), github, requiredContexts, repo))
    }

    const pullsRes = await github.request('read', `${repoPath}/pulls?state=open&per_page=30`, { repository: repo })
    if (pullsRes._tag === 'Err') {
      warnings.push(`\`${repo}\`: ${pullsRes.error.message}`)
      continue
    }

    const rawPulls = Array.isArray(pullsRes.value.data) ? pullsRes.value.data : []
    for (const rawPr of rawPulls) {
      const pr = githubObject(rawPr)
      if (!pr || pr.draft === true || !githubId(pr.number))
        continue

      const prNumber = pr.number
      const filesRes = await github.request('read', `${repoPath}/pulls/${prNumber}/files?per_page=100`, { repository: repo })
      if (filesRes._tag === 'Err') {
        warnings.push(`\`${repo}#${prNumber}\`: failed to load changed files (${filesRes.error.message})`)
        continue
      }

      const files = mapGitHubPullRequestFiles(filesRes.value.data)
      const floor = evaluateMergeRiskFloor(files, repoConfig.policy.mergeRisk, {
        ...(repoConfig.protectedPaths ? { extraProtectedPaths: repoConfig.protectedPaths } : {}),
      })

      const commentsRes = await github.request('read', `${repoPath}/issues/${prNumber}/comments?per_page=50`, { repository: repo })
      if (commentsRes._tag === 'Err') {
        warnings.push(`\`${repo}#${prNumber}\`: failed to load review comments (${commentsRes.error.message})`)
        continue
      }

      const overviewMarker = formatOverviewMarker(prNumber)
      const rawComments = Array.isArray(commentsRes.value.data) ? commentsRes.value.data : []
      let latestOverviewBody: string | undefined
      for (let i = rawComments.length - 1; i >= 0; i--) {
        const comment = githubObject(rawComments[i])
        if (!comment || typeof comment.body !== 'string')
          continue
        if (!comment.body.includes(overviewMarker))
          continue
        if (!isTrustedBotAuthor(comment, trustOptions) && !isTrustedStateAuthor(comment, trustOptions))
          continue
        latestOverviewBody = comment.body
        break
      }

      const overview = latestOverviewBody !== undefined ? parseOverviewReviewComment(latestOverviewBody) : null
      const headObj = githubObject(pr.head)
      const headRepoObj = githubObject(headObj?.repo)
      const headRepoFullName = typeof headRepoObj?.full_name === 'string' ? headRepoObj.full_name.trim() : ''
      const isExternalFork = headRepoFullName.length === 0 || headRepoFullName.toLowerCase() !== repo.toLowerCase()

      const assessment = assessPullRequest({
        worth: overview ? (overview.isReject ? 0 : overview.worth) : 3,
        ...(overview
          ? (overview.isReject
              ? { value: 0 }
              : overview.value !== undefined
                ? { value: overview.value }
                : {})
          : {}),
        floor,
        ...(overview?.isDelicate ? { agentEase: Math.min(floor.easeFloor, repoConfig.policy.delicateMaxEase) as EaseTier } : {}),
        ciStatus: overview ? await readHeadCiStatus(pr) : 'pending',
        hasTargetedTest: floor.testFiles > 0 || floor.prodFiles === 0 || !repoConfig.policy.fastMerge.requireTestChange,
        isProseOnly: floor.isProseOnly,
        ...(overview?.isBlocked ? { findings: [{ severity: 'high', confidence: 90 }] } : {}),
        mergeProofEligible: overview?.isReady === true,
        isFork: isExternalFork,
        policy: repoConfig.policy,
      })

      if (assessment.needsYou) {
        const prBaseRefRaw = githubObject(pr.base)?.ref
        const prBaseRef = typeof prBaseRefRaw === 'string' && prBaseRefRaw.trim().length > 0
          ? prBaseRefRaw.trim()
          : undefined
        const codeownersRules = shouldResolveCodeowners
          ? await loadRepoCodeowners(repoPath, repo, prBaseRef)
          : []
        const matchedOwners = matchCodeownersForPaths(codeownersRules, files.map(file => file.path))
        if (
          normalizedOwnerFilter !== undefined
          && !matchedOwners.some(owner => owner.toLowerCase() === normalizedOwnerFilter)
        ) {
          continue
        }
        if (matchedOwners.length > 0)
          prOwners[`${repo}#${prNumber}`] = matchedOwners
        const title = typeof pr.title === 'string' && pr.title.trim().length > 0 ? pr.title.trim() : undefined
        const url = typeof pr.html_url === 'string' && pr.html_url.trim().length > 0 ? pr.html_url.trim() : undefined
        needsYouPrs.push({
          repo,
          prNumber,
          ...(title ? { title } : {}),
          ...(url ? { url } : {}),
          assessment,
          fleetPriority: repoConfig.policy.fleetPriority,
        })
      }
    }

    const issuesPageRes = await github.paginate('read', `${repoPath}/issues?state=open&per_page=100`, {
      maxPages: MAX_STATE_ISSUE_PAGES,
      repository: repo,
      onPage: (items) => {
        for (const rawIssue of items) {
          const issue = githubObject(rawIssue)
          if (!issue || 'pull_request' in issue || !githubId(issue.number) || typeof issue.body !== 'string')
            continue
          if (!issue.body.includes(STATE_MARKER_PREFIX))
            continue
          if (
            issue.body.includes(FLEET_NEEDS_YOU_MARKER)
            || issue.body.includes(LEGACY_FLEET_DIGEST_MARKER)
            || issue.body.includes(FLEET_OWNER_DIGEST_MARKER_PREFIX)
          ) {
            continue
          }
          if (!isTrustedStateAuthor(issue, trustOptions))
            continue
          trackingIssues.push({
            repo,
            number: issue.number,
            title: typeof issue.title === 'string' ? issue.title : '',
            url: typeof issue.html_url === 'string' ? issue.html_url : '',
            updatedAt: typeof issue.updated_at === 'string' ? issue.updated_at : '',
          })
        }
      },
    })
    if (issuesPageRes._tag === 'Err') {
      warnings.push(`\`${repo}\`: failed to load tracking issues (${issuesPageRes.error.message})`)
      continue
    }
  }

  const updatedAt = options.updatedAt ?? new Date().toISOString()
  let effectiveOutcomes: readonly OutcomeRecord[] | undefined = options.outcomes
  let outcomeCollectionComplete = true
  const outcomeWindowDays = options.outcomeWindowDays ?? 30
  if (effectiveOutcomes === undefined && options.collectOutcomes === true) {
    const collected: OutcomeRecord[] = []
    const nowDate = new Date(updatedAt)
    for (const repo of repos) {
      const outcomeRes = await collectGitHubOutcomeRecords({
        repo,
        github,
        windowDays: outcomeWindowDays,
        ...(options.outcomeMaxPages !== undefined ? { maxPages: options.outcomeMaxPages } : {}),
        trustOptions,
        now: Number.isFinite(nowDate.getTime()) ? nowDate : new Date(),
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (outcomeRes._tag === 'Err') {
        outcomeCollectionComplete = false
        warnings.push(`\`${repo}\`: failed to collect merged PR outcomes (${outcomeRes.error.message})`)
        continue
      }
      if (!outcomeRes.value.complete) {
        outcomeCollectionComplete = false
        warnings.push(`\`${repo}\`: merged PR outcome collection truncated before reaching window boundary`)
      }
      collected.push(...outcomeRes.value.records)
    }
    effectiveOutcomes = collected
  }
  let dxFunnel: DxFunnelMetrics | undefined
  let circuitBreaker: CircuitBreakerStatus | undefined
  let outcomeHealthMarkdown: string | undefined
  if (effectiveOutcomes && effectiveOutcomes.length > 0 && outcomeCollectionComplete) {
    dxFunnel = computeDxFunnelMetrics(effectiveOutcomes)
    circuitBreaker = evaluateOutcomeCircuitBreaker(effectiveOutcomes, options.circuitBreakerPolicy)
    outcomeHealthMarkdown = `${formatOutcomeSummaryMarker(dxFunnel, circuitBreaker, outcomeWindowDays)}\n${renderOutcomeHealthSection(dxFunnel, circuitBreaker)}`
  }
  else if (!outcomeCollectionComplete) {
    const collectedCount = effectiveOutcomes?.length ?? 0
    outcomeHealthMarkdown = [
      '### Outer loop health & DX funnel',
      '',
      `⚠️ **Circuit breaker withheld (incomplete outcome coverage)** · collected \`${collectedCount}\` merged PRs across partial repository/window data. See warnings below before relying on fleet health.`,
    ].join('\n')
  }
  const hasMatchedOwners = Object.keys(prOwners).length > 0
  const rawBody = renderFleetDigestWithExtras(
    needsYouPrs,
    trackingIssues,
    warnings,
    updatedAt,
    outcomeHealthMarkdown,
    hasMatchedOwners ? prOwners : undefined,
  )
  const targetMarker = normalizedOwnerFilter !== undefined
    ? formatOwnerDigestMarker(normalizedOwnerFilter)
    : FLEET_NEEDS_YOU_MARKER
  const targetTitle = normalizedOwnerFilter !== undefined
    ? `${FLEET_DIGEST_ISSUE_TITLE} (${normalizedOwnerFilter})`
    : FLEET_DIGEST_ISSUE_TITLE
  const body = normalizedOwnerFilter !== undefined
    ? rawBody.replace(FLEET_NEEDS_YOU_MARKER, targetMarker)
    : rawBody

  if (dryRun) {
    return ok({
      body,
      needsYouPrs,
      ...(hasMatchedOwners ? { prOwners } : {}),
      trackingIssues,
      warnings,
      ...(dxFunnel ? { dxFunnel } : {}),
      ...(circuitBreaker ? { circuitBreaker } : {}),
      action: 'dry_run',
    })
  }

  const digestOwner = parsedDigestRepo!.owner
  const digestName = parsedDigestRepo!.name
  const digestRepoPath = `/repos/${encodeURIComponent(digestOwner)}/${encodeURIComponent(digestName)}`

  let existingPrimary: Record<string, unknown> | undefined
  let existingLegacy: Record<string, unknown> | undefined
  const digestSearchRes = await github.paginate('comment', `${digestRepoPath}/issues?state=open&per_page=100`, {
    maxPages: MAX_STATE_ISSUE_PAGES,
    repository: digestRepo!,
    onPage: (items) => {
      for (const rawIssue of items) {
        const issue = githubObject(rawIssue)
        if (!issue || 'pull_request' in issue || !githubId(issue.number) || typeof issue.body !== 'string')
          continue
        if (!isTrustedStateAuthor(issue, trustOptions))
          continue
        if (!existingPrimary && issue.body.includes(targetMarker)) {
          existingPrimary = issue
          return false
        }
        if (normalizedOwnerFilter === undefined && !existingLegacy && issue.body.includes(LEGACY_FLEET_DIGEST_MARKER))
          existingLegacy = issue
      }
      return true
    },
  })
  if (digestSearchRes._tag === 'Err')
    return digestSearchRes

  const existing = existingPrimary ?? existingLegacy
  if (existing && githubId(existing.number)) {
    const patched = await github.request('comment', `${digestRepoPath}/issues/${existing.number}`, {
      repository: digestRepo!,
      method: 'PATCH',
      body: {
        title: targetTitle,
        body,
      },
    })
    if (patched._tag === 'Err')
      return patched
    const patchedObj = githubObject(patched.value.data)
    const issueUrl = typeof patchedObj?.html_url === 'string'
      ? patchedObj.html_url
      : typeof existing.html_url === 'string'
        ? existing.html_url
        : undefined
    return ok({
      body,
      needsYouPrs,
      ...(hasMatchedOwners ? { prOwners } : {}),
      trackingIssues,
      warnings,
      ...(dxFunnel ? { dxFunnel } : {}),
      ...(circuitBreaker ? { circuitBreaker } : {}),
      issueNumber: existing.number,
      ...(issueUrl ? { issueUrl } : {}),
      action: 'updated',
    })
  }

  const created = await github.request('comment', `${digestRepoPath}/issues`, {
    repository: digestRepo!,
    method: 'POST',
    body: {
      title: targetTitle,
      body,
    },
  })
  if (created._tag === 'Err')
    return created
  const createdObj = githubObject(created.value.data)
  const issueNumber = githubId(createdObj?.number) ? createdObj.number : undefined
  const issueUrl = typeof createdObj?.html_url === 'string' ? createdObj.html_url : undefined
  return ok({
    body,
    needsYouPrs,
    ...(hasMatchedOwners ? { prOwners } : {}),
    trackingIssues,
    warnings,
    ...(dxFunnel ? { dxFunnel } : {}),
    ...(circuitBreaker ? { circuitBreaker } : {}),
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    ...(issueUrl ? { issueUrl } : {}),
    action: 'created',
  })
}
