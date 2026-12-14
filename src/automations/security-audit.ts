import type { AutomationContext, AutomationGhClient, AutomationScriptReturn } from '../automation.ts'
import { createHash } from 'node:crypto'

export const secrets = [] as const

export type SecuritySeverity = 'critical' | 'high' | 'medium' | 'low'
export type SecurityAlertSource = 'dependabot' | 'code-scanning' | 'secret-scanning'

export interface SecurityAlertSummary {
  readonly source: SecurityAlertSource
  readonly number: number
  readonly severity: SecuritySeverity
  readonly identifier: string
  readonly title: string
  readonly packageOrPath: string
  readonly state: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly htmlUrl: string
  readonly cveId?: string
  readonly ghsaId?: string
  readonly patchedVersion?: string
}

export interface SecuritySourceCoverage {
  readonly source: SecurityAlertSource
  readonly status: 'ok' | 'disabled' | 'denied' | 'error'
  readonly openCount: number
  readonly truncated?: boolean
  readonly nextCursor?: string
  readonly reason?: string
}

interface SecurityToolContext {
  readonly repository?: string
  readonly gh?: AutomationGhClient
}

const ALL_SOURCES: readonly SecurityAlertSource[] = ['dependabot', 'code-scanning', 'secret-scanning']
const DEFAULT_MIN_SEVERITY: SecuritySeverity = 'high'
const DEFAULT_COOLDOWN_DAYS = 7
const DAY_MS = 86_400_000
const MAX_ALERTS_IN_CONTEXT = 20
const MAX_ALERT_PAGES = 5
const ALERT_PAGE_SIZE_FALLBACKS = [10, 5, 2, 1] as const
const FINGERPRINT_MARKER_KEY = 'security-fingerprint'
const COVERAGE_MARKER_KEY = 'security-coverage'
const CURSOR_MARKER_PREFIX = 'security-cursor-'
const MAX_CURSOR_QUERY_LENGTH = 250
const STATUS_BLOCK_START = '<!-- pulld:state-data:security-status:start -->'
const STATUS_BLOCK_END = '<!-- pulld:state-data:security-status:end -->'
const TRANSIENT_MARKER_PATTERN = /<!--\s*pulld:state-data:(?:security-cursor-[\w.-]+|security-coverage):[^\n<>]{0,256}-->/gi
const ALLOWED_CURSOR_PARAM_KEYS = new Set(['state', 'per_page', 'after', 'before', 'page', 'direction', 'sort'])

const SEVERITY_RANK: Readonly<Record<SecuritySeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

const SOURCE_RANK: Readonly<Record<SecurityAlertSource, number>> = {
  'secret-scanning': 3,
  'code-scanning': 2,
  'dependabot': 1,
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function asStr(value: unknown, maxLen = 240): string {
  if (typeof value !== 'string')
    return ''
  return value.replaceAll(/\s+/g, ' ').trim().slice(0, maxLen)
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/** Normalizes GitHub Dependabot, CodeQL, and SARIF severity labels onto Pulld's 4-level scale. */
export function parseSecuritySeverity(raw: unknown): SecuritySeverity {
  const lower = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (lower === 'critical')
    return 'critical'
  if (lower === 'high' || lower === 'error')
    return 'high'
  if (lower === 'medium' || lower === 'moderate' || lower === 'warning')
    return 'medium'
  return 'low'
}

export function normalizeDependabotAlerts(raw: unknown): SecurityAlertSummary[] {
  if (!Array.isArray(raw))
    return []
  const out: SecurityAlertSummary[] = []
  for (const entry of raw) {
    const item = asObj(entry)
    if (!item)
      continue
    const number = asPositiveInt(item.number)
    if (number === null)
      continue
    const state = asStr(item.state, 32).toLowerCase() || 'open'
    if (state !== 'open')
      continue
    const advisory = asObj(item.security_advisory)
    const vulnerability = asObj(item.security_vulnerability)
    const dep = asObj(item.dependency)
    const pkg = asObj(dep?.package) ?? asObj(vulnerability?.package)
    const ghsaId = asStr(advisory?.ghsa_id, 64)
    const cveId = asStr(advisory?.cve_id, 64)
    const identifier = ghsaId || cveId || `dependabot-${number}`
    const severity = parseSecuritySeverity(advisory?.severity ?? vulnerability?.severity)
    const pkgName = asStr(pkg?.name, 120)
    const manifestPath = asStr(dep?.manifest_path, 160)
    const packageOrPath = pkgName && manifestPath ? `${pkgName} (${manifestPath})` : (pkgName || manifestPath || 'unknown')
    const patchedVersion = asStr(asObj(vulnerability?.first_patched_version)?.identifier, 64)
    const title = asStr(advisory?.summary, 200) || `Dependabot alert #${number}`
    out.push({
      source: 'dependabot',
      number,
      severity,
      identifier,
      title,
      packageOrPath,
      state,
      createdAt: asStr(item.created_at, 64),
      updatedAt: asStr(item.updated_at, 64),
      htmlUrl: asStr(item.html_url, 240),
      ...(cveId ? { cveId } : {}),
      ...(ghsaId ? { ghsaId } : {}),
      ...(patchedVersion ? { patchedVersion } : {}),
    })
  }
  return out
}

export function normalizeCodeScanningAlerts(raw: unknown): SecurityAlertSummary[] {
  if (!Array.isArray(raw))
    return []
  const out: SecurityAlertSummary[] = []
  for (const entry of raw) {
    const item = asObj(entry)
    if (!item)
      continue
    const number = asPositiveInt(item.number)
    if (number === null)
      continue
    const state = asStr(item.state, 32).toLowerCase() || 'open'
    if (state !== 'open')
      continue
    const rule = asObj(item.rule)
    const instance = asObj(item.most_recent_instance)
    const location = asObj(instance?.location)
    const identifier = asStr(rule?.id, 120) || `code-scanning-${number}`
    const severity = parseSecuritySeverity(rule?.security_severity_level ?? rule?.severity)
    const path = asStr(location?.path, 180)
    const startLine = asPositiveInt(location?.start_line)
    const packageOrPath = path ? (startLine !== null ? `${path}:${startLine}` : path) : 'unknown'
    const title = asStr(rule?.description ?? asObj(instance?.message)?.text, 200) || `Code scanning alert #${number}`
    out.push({
      source: 'code-scanning',
      number,
      severity,
      identifier,
      title,
      packageOrPath,
      state,
      createdAt: asStr(item.created_at, 64),
      updatedAt: asStr(item.updated_at, 64),
      htmlUrl: asStr(item.html_url, 240),
    })
  }
  return out
}

/**
 * Normalizes secret-scanning alerts while strictly omitting raw leaked secret values.
 */
export function normalizeSecretScanningAlerts(raw: unknown): SecurityAlertSummary[] {
  if (!Array.isArray(raw))
    return []
  const out: SecurityAlertSummary[] = []
  for (const entry of raw) {
    const item = asObj(entry)
    if (!item)
      continue
    const number = asPositiveInt(item.number)
    if (number === null)
      continue
    const state = asStr(item.state, 32).toLowerCase() || 'open'
    if (state !== 'open')
      continue
    const secretType = asStr(item.secret_type, 100) || 'secret'
    const displayName = asStr(item.secret_type_display_name, 160) || secretType
    out.push({
      source: 'secret-scanning',
      number,
      severity: 'critical',
      identifier: secretType,
      title: `Exposed secret: ${displayName}`,
      packageOrPath: secretType,
      state,
      createdAt: asStr(item.created_at, 64),
      updatedAt: asStr(item.updated_at, 64),
      htmlUrl: asStr(item.html_url, 240),
    })
  }
  return out
}

export function computeSecurityAlertsFingerprint(alerts: readonly SecurityAlertSummary[]): string {
  const canonical = [...alerts]
    .map(alert => `${alert.source}:${alert.number}:${alert.severity}:${alert.identifier}`)
    .sort()
  return createHash('sha256').update(canonical.join('\n')).digest('hex').slice(0, 16)
}

function parseEnabledSources(raw: string | undefined): SecurityAlertSource[] {
  if (!raw?.trim())
    return [...ALL_SOURCES]
  const valid = new Set<string>(ALL_SOURCES)
  const selected: SecurityAlertSource[] = []
  for (const token of raw.split(',')) {
    const normalized = token.trim().toLowerCase()
    if (valid.has(normalized) && !selected.includes(normalized as SecurityAlertSource))
      selected.push(normalized as SecurityAlertSource)
  }
  return selected.length > 0 ? selected : [...ALL_SOURCES]
}

function parseMinSeverity(raw: string | undefined): SecuritySeverity {
  if (!raw?.trim())
    return DEFAULT_MIN_SEVERITY
  const lower = raw.trim().toLowerCase()
  if (lower === 'critical' || lower === 'high' || lower === 'medium' || lower === 'low')
    return lower
  return DEFAULT_MIN_SEVERITY
}

function parseCooldownDays(raw: string | undefined): number {
  if (!raw?.trim())
    return DEFAULT_COOLDOWN_DAYS
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < 0)
    return DEFAULT_COOLDOWN_DAYS
  return Math.min(90, Math.round(parsed))
}

function classifySourceError(message: string): 'disabled' | 'denied' | 'error' {
  if (/not enabled|must be enabled|disabled for this repository|advanced security must be enabled|alerts are disabled|secret scanning is disabled|no analysis found/i.test(message))
    return 'disabled'
  if (/\b(?:401|403)\b|resource not accessible|must have .* permission|forbidden/i.test(message))
    return 'denied'
  return 'error'
}

function extractStateMarkerValue(body: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`<!--\\s*pulld:state-data:${escaped}:([^\\n>]+?)\\s*-->`, 'i').exec(body)
  return match?.[1]?.trim() ?? null
}

function formatCoverageLine(coverage: readonly SecuritySourceCoverage[]): string {
  return coverage
    .map(item => item.status === 'ok'
      ? `${item.source}: ${item.openCount} open${item.truncated ? ' (truncated)' : ''}`
      : `${item.source}: ${item.status}`)
    .join(' · ')
}

function parseRepoSlug(repo: string | undefined): { owner: string, name: string } | null {
  const trimmed = repo?.trim() ?? ''
  const parts = trimmed.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1] || !/^[\w.-]+$/.test(parts[0]) || !/^[\w.-]+$/.test(parts[1]))
    return null
  return { owner: parts[0], name: parts[1] }
}

function isPreviouslyReported(body: string, alert: SecurityAlertSummary): boolean {
  if (!body)
    return false
  return body.includes(`${alert.source}#${alert.number}`)
    || body.includes(alert.identifier)
    || (alert.htmlUrl.length > 0 && body.includes(alert.htmlUrl))
}

export const tools = {
  'gh-security-alert': {
    description: 'Fetch allowlisted triage metadata for one GitHub Dependabot, CodeQL, or Secret Scanning alert (never returns raw leaked secret values).',
    args: {
      source: {
        type: 'enum',
        values: ['dependabot', 'code-scanning', 'secret-scanning'],
        required: true,
        description: 'GitHub security alert source.',
      },
      alertNumber: {
        type: 'int',
        required: true,
        min: 1,
        description: 'Numeric GitHub security alert number.',
      },
    },
    async run(args: { source: SecurityAlertSource, alertNumber: number }, ctx: SecurityToolContext) {
      if (!ALL_SOURCES.includes(args.source))
        throw new Error(`Unsupported security alert source "${String(args.source)}".`)
      if (!Number.isSafeInteger(args.alertNumber) || args.alertNumber < 1)
        throw new Error('alertNumber must be a positive integer.')
      const repo = parseRepoSlug(ctx.repository)
      if (!repo)
        throw new Error('gh-security-alert requires a valid owner/name repository.')
      if (!ctx.gh)
        throw new Error('gh-security-alert requires the brokered GitHub client (ctx.gh).')

      const repoPath = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
      if (args.source !== 'dependabot') {
        let repoPrivate = false
        try {
          const repoMeta = asObj(await ctx.gh.json<unknown>(['api', repoPath]))
          repoPrivate = repoMeta?.private === true
        }
        catch {
          repoPrivate = false
        }
        if (!repoPrivate) {
          throw new Error(
            `gh-security-alert only allows Dependabot alerts on public or unverified repositories; "${args.source}" alerts require a verified private repository.`,
          )
        }
      }

      const endpoint = `${repoPath}/${args.source}/alerts/${args.alertNumber}`
      const raw = asObj(await ctx.gh.json<unknown>(['api', endpoint]))
      if (!raw)
        throw new Error(`GitHub ${args.source} alert #${args.alertNumber} returned invalid JSON.`)

      if (args.source === 'dependabot') {
        const summary = normalizeDependabotAlerts([raw])[0]
        const advisory = asObj(raw.security_advisory)
        const vuln = asObj(raw.security_vulnerability)
        return {
          ...(summary ?? { source: 'dependabot', number: args.alertNumber }),
          vulnerableVersionRange: asStr(vuln?.vulnerable_version_range, 120),
          description: asStr(advisory?.description, 1200),
          ecosystem: asStr(asObj(asObj(raw.dependency)?.package)?.ecosystem, 64),
          scope: asStr(asObj(raw.dependency)?.scope, 32),
        }
      }

      if (args.source === 'code-scanning') {
        const summary = normalizeCodeScanningAlerts([raw])[0]
        const rule = asObj(raw.rule)
        const instance = asObj(raw.most_recent_instance)
        const location = asObj(instance?.location)
        return {
          ...(summary ?? { source: 'code-scanning', number: args.alertNumber }),
          toolName: asStr(asObj(raw.tool)?.name, 80),
          ruleHelp: asStr(rule?.full_description ?? rule?.description, 1200),
          message: asStr(asObj(instance?.message)?.text, 600),
          ref: asStr(instance?.ref, 120),
          path: asStr(location?.path, 200),
          startLine: asPositiveInt(location?.start_line),
          endLine: asPositiveInt(location?.end_line),
        }
      }

      // Secret scanning: strictly omit the raw `secret` field so leaked credentials never cross to the daemon.
      const summary = normalizeSecretScanningAlerts([raw])[0]
      return {
        ...(summary ?? { source: 'secret-scanning', number: args.alertNumber }),
        validity: asStr(raw.validity, 32),
        pushProtectionBypassed: raw.push_protection_bypassed === true,
        publiclyLeaked: raw.publicly_leaked === true,
      }
    },
  },
} as const

const LINK_NEXT_PATTERN = /<([^>]+)>;\s*rel="?next"?/i

function extractNextAlertEndpoint(
  headersBlock: string,
  repoPath: string,
  source: SecurityAlertSource,
): string | undefined {
  for (const line of headersBlock.split(/\r?\n/)) {
    if (!line.toLowerCase().startsWith('link:'))
      continue
    const value = line.slice(5)
    for (const part of value.split(',')) {
      const match = LINK_NEXT_PATTERN.exec(part)
      if (!match?.[1])
        continue
      const rawTarget = match[1].trim()
      try {
        const parsed = new URL(rawTarget, 'https://api.github.com')
        if (!parsed.search)
          continue
        if (!parsed.pathname.endsWith(`/${source}/alerts`))
          continue
        return `${repoPath}/${source}/alerts${parsed.search}`
      }
      catch {
        continue
      }
    }
  }
  return undefined
}

export function parseGhIncludeResponse(
  raw: string,
  repoPath: string,
  source: SecurityAlertSource,
): { payload: unknown, nextEndpoint?: string } {
  if (raw.trimEnd().endsWith('...[truncated]'))
    throw new Error('GitHub API response truncated at output limit.')

  const trimmed = raw.trimStart()
  if (trimmed.startsWith('[') || trimmed.startsWith('{'))
    return { payload: JSON.parse(trimmed) }

  let remainder = trimmed
  let lastHeaders = ''
  while (remainder.startsWith('HTTP/')) {
    const crlfSplit = remainder.indexOf('\r\n\r\n')
    const lfSplit = remainder.indexOf('\n\n')
    let splitIdx = -1
    let sepLen = 0
    if (crlfSplit !== -1 && (lfSplit === -1 || crlfSplit < lfSplit)) {
      splitIdx = crlfSplit
      sepLen = 4
    }
    else if (lfSplit !== -1) {
      splitIdx = lfSplit
      sepLen = 2
    }
    if (splitIdx === -1)
      break
    lastHeaders = remainder.slice(0, splitIdx)
    remainder = remainder.slice(splitIdx + sepLen).trimStart()
  }

  const payload = remainder.length > 0 ? JSON.parse(remainder) : []
  const nextEndpoint = extractNextAlertEndpoint(lastHeaders, repoPath, source)
  return {
    payload,
    ...(nextEndpoint ? { nextEndpoint } : {}),
  }
}

function isOversizedAlertResponseError(error: unknown): boolean {
  if (error instanceof SyntaxError)
    return true
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return message.includes('maxbuffer')
    || message.includes('output limit')
    || message.includes('output cap')
    || message.includes('exceeded')
    || message.includes('truncated')
    || message.includes('unexpected end of json')
    || message.includes('unterminated string')
    || message.includes('invalid json')
}

function isSafeCursorQuery(value: string | undefined): value is string {
  if (!value || value.length > MAX_CURSOR_QUERY_LENGTH || /[\n\r<>]/.test(value))
    return false
  let params: URLSearchParams
  try {
    params = new URLSearchParams(value)
  }
  catch {
    return false
  }
  if (params.get('state') !== 'open')
    return false
  let hasPaginationKey = false
  for (const [key, paramVal] of params.entries()) {
    if (!ALLOWED_CURSOR_PARAM_KEYS.has(key))
      return false
    if (!/^[\w.%+/=-]{1,200}$/.test(paramVal))
      return false
    if (key === 'after' || key === 'before' || key === 'page')
      hasPaginationKey = true
  }
  return hasPaginationKey
}

function parseEndpointPerPage(endpoint: string, fallback: number): number {
  try {
    const raw = new URL(endpoint, 'https://api.github.com').searchParams.get('per_page')
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
  }
  catch {
    return fallback
  }
}

function nextSmallerPageSize(currentPerPage: number): number | undefined {
  return ALERT_PAGE_SIZE_FALLBACKS.find(size => size < currentPerPage)
}

function setEndpointPerPage(
  endpoint: string,
  repoPath: string,
  source: SecurityAlertSource,
  perPage: number,
): string {
  const parsed = new URL(endpoint, 'https://api.github.com')
  parsed.searchParams.set('per_page', String(perPage))
  return `${repoPath}/${source}/alerts${parsed.search}`
}

function extractCursorQuery(endpoint: string): string | undefined {
  try {
    const parsed = new URL(endpoint, 'https://api.github.com')
    const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : parsed.search
    return isSafeCursorQuery(query) ? query : undefined
  }
  catch {
    return undefined
  }
}

function computeCoverageSignature(coverage: readonly SecuritySourceCoverage[]): string {
  const lines = coverage.map(item =>
    `${item.source}:${item.status}:${item.truncated ? 't' : 'f'}:${item.nextCursor ?? ''}`,
  )
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 12)
}

function stripStatusBlockAndTransientMarkers(body: string): string {
  let cleaned = body
  const startIdx = cleaned.indexOf(STATUS_BLOCK_START)
  const endIdx = cleaned.indexOf(STATUS_BLOCK_END)
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    cleaned = `${cleaned.slice(0, startIdx)}${cleaned.slice(endIdx + STATUS_BLOCK_END.length)}`
  }
  return cleaned
    .replace(TRANSIENT_MARKER_PATTERN, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function buildPreservedStatusIssueBody(input: {
  priorBody?: string
  coverageSignature: string
  cursorMarkers: readonly string[]
  statusLines: readonly string[]
}): string {
  const preservedBody = input.priorBody ? stripStatusBlockAndTransientMarkers(input.priorBody) : ''
  const headerLines = [
    STATUS_BLOCK_START,
    `<!-- pulld:state-data:${COVERAGE_MARKER_KEY}:${input.coverageSignature} -->`,
    ...input.cursorMarkers,
    ...input.statusLines,
    STATUS_BLOCK_END,
  ]
  return preservedBody.length > 0
    ? `${headerLines.join('\n')}\n\n${preservedBody}`
    : headerLines.join('\n')
}

export default async function securityAudit(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const repo = parseRepoSlug(ctx.repository)
  if (!repo)
    throw new Error(`Invalid repository "${ctx.repository}" for security-audit.`)

  const sources = parseEnabledSources(ctx.env?.SECURITY_SOURCES)
  const minSeverity = parseMinSeverity(ctx.env?.SECURITY_MIN_SEVERITY)
  const cooldownDays = parseCooldownDays(ctx.env?.SECURITY_COOLDOWN_DAYS)
  const minRank = SEVERITY_RANK[minSeverity]
  const repoPath = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`

  // Check repository visibility so private CodeQL and secret-scanning alert IDs are never posted to public issues.
  let repoPrivate = false
  let repoVisibilityVerified = false
  try {
    const repoMeta = asObj(await ctx.gh.json<unknown>(['api', repoPath]))
    if (typeof repoMeta?.private === 'boolean') {
      repoPrivate = repoMeta.private
      repoVisibilityVerified = true
    }
  }
  catch {
    // Fail closed to non-private and unverified when repository visibility cannot be checked.
    repoPrivate = false
    repoVisibilityVerified = false
  }

  // On non-private or unverified repositories, scan Dependabot only so restricted CodeQL and secret-scanning data never enters the run.
  const scanSources = repoPrivate
    ? sources
    : sources.filter(source => source === 'dependabot')
  const skippedUnverifiedSources = !repoVisibilityVerified
    ? sources.filter(source => source !== 'dependabot')
    : []
  if (scanSources.length === 0 && skippedUnverifiedSources.length === 0)
    return null

  const allAlerts: SecurityAlertSummary[] = []
  const coverage: SecuritySourceCoverage[] = skippedUnverifiedSources.map(source => ({
    source,
    status: 'error',
    openCount: 0,
    reason: 'Repository visibility could not be verified; skipped restricted alert source.',
  }))
  let resumedFromCursor = false

  for (const source of scanSources) {
    const sourceAlerts: SecurityAlertSummary[] = []
    let status: SecuritySourceCoverage['status'] = 'ok'
    let reason: string | undefined
    let truncated = false
    let nextCursor: string | undefined

    const savedCursor = ctx.stateIssue
      ? extractStateMarkerValue(ctx.stateIssue.body, `${CURSOR_MARKER_PREFIX}${source}`) ?? undefined
      : undefined
    let nextEndpoint: string | undefined
    if (isSafeCursorQuery(savedCursor)) {
      resumedFromCursor = true
      nextEndpoint = `${repoPath}/${source}/alerts?${savedCursor}`
    }
    else {
      nextEndpoint = `${repoPath}/${source}/alerts?state=open&per_page=${ALERT_PAGE_SIZE_FALLBACKS[0]}`
    }

    const visitedEndpoints = new Set<string>()

    for (let page = 1; page <= MAX_ALERT_PAGES && nextEndpoint; page++) {
      const currentEndpoint = nextEndpoint
      if (visitedEndpoints.has(currentEndpoint))
        break
      visitedEndpoints.add(currentEndpoint)

      let parsed: { payload: unknown, nextEndpoint?: string } | undefined
      let pageError: unknown
      let attemptEndpoint = currentEndpoint
      let attemptPerPage = parseEndpointPerPage(currentEndpoint, ALERT_PAGE_SIZE_FALLBACKS[0])
      while (true) {
        try {
          const rawResponse = await ctx.gh.text(['api', '--include', attemptEndpoint])
          parsed = parseGhIncludeResponse(rawResponse, repoPath, source)
          pageError = undefined
          break
        }
        catch (cause) {
          pageError = cause
          const smaller = isOversizedAlertResponseError(cause) ? nextSmallerPageSize(attemptPerPage) : undefined
          if (smaller === undefined)
            break
          attemptPerPage = smaller
          attemptEndpoint = setEndpointPerPage(currentEndpoint, repoPath, source, smaller)
        }
      }

      if (pageError !== undefined || !parsed) {
        const message = pageError instanceof Error ? pageError.message : String(pageError ?? 'Unknown error')
        if (page === 1) {
          status = classifySourceError(message)
          reason = asStr(message, 180)
        }
        else {
          status = 'error'
          reason = `Page ${page} failed: ${asStr(message, 160)}`
          truncated = true
          nextCursor = extractCursorQuery(currentEndpoint)
        }
        break
      }

      const rawItems = Array.isArray(parsed.payload) ? parsed.payload : []
      const normalized = source === 'dependabot'
        ? normalizeDependabotAlerts(rawItems)
        : source === 'code-scanning'
          ? normalizeCodeScanningAlerts(rawItems)
          : normalizeSecretScanningAlerts(rawItems)
      sourceAlerts.push(...normalized)
      nextEndpoint = parsed.nextEndpoint
      if (nextEndpoint && page === MAX_ALERT_PAGES) {
        truncated = true
        nextCursor = extractCursorQuery(nextEndpoint)
      }
    }

    allAlerts.push(...sourceAlerts)
    coverage.push({
      source,
      status,
      openCount: sourceAlerts.length,
      ...(truncated ? { truncated: true } : {}),
      ...(nextCursor ? { nextCursor } : {}),
      ...(reason ? { reason } : {}),
    })
  }

  const anyReadable = coverage.some(item => item.status === 'ok' || item.status === 'disabled')
  if (!anyReadable) {
    const detail = coverage.map(item => `${item.source} (${item.status}): ${item.reason ?? 'failed'}`).join('; ')
    throw new Error(`Security audit failed across all configured sources (${detail}).`)
  }

  const coverageComplete = coverage.every(item => (item.status === 'ok' || item.status === 'disabled') && !item.truncated)
  const failedSources = coverage.filter(item => item.status === 'denied' || item.status === 'error')
  const coverageSignature = computeCoverageSignature(coverage)
  const unfinishedCursors = coverage
    .filter(item => item.nextCursor !== undefined && (repoPrivate || item.source === 'dependabot'))
    .map(item => ({ source: item.source, cursor: item.nextCursor! }))
  const cursorMarkers = unfinishedCursors.map(
    item => `<!-- pulld:state-data:${CURSOR_MARKER_PREFIX}${item.source}:${item.cursor} -->`,
  )

  const priorBody = ctx.stateIssue?.body ?? ''
  const previousCoverage = ctx.stateIssue
    ? extractStateMarkerValue(ctx.stateIssue.body, COVERAGE_MARKER_KEY)
    : null
  const actionable = allAlerts
    .filter(alert => SEVERITY_RANK[alert.severity] >= minRank)
    .sort((left, right) => {
      const leftSeen = isPreviouslyReported(priorBody, left) ? 1 : 0
      const rightSeen = isPreviouslyReported(priorBody, right) ? 1 : 0
      if (leftSeen !== rightSeen)
        return leftSeen - rightSeen
      const sevDiff = SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
      if (sevDiff !== 0)
        return sevDiff
      const srcDiff = SOURCE_RANK[right.source] - SOURCE_RANK[left.source]
      if (srcDiff !== 0)
        return srcDiff
      return left.number - right.number
    })

  if (actionable.length === 0) {
    if (unfinishedCursors.length > 0 || !coverageComplete) {
      const updatedMs = ctx.stateIssue?.updatedAt ? Date.parse(ctx.stateIssue.updatedAt) : Number.NaN
      if (
        unfinishedCursors.length === 0
        && ctx.stateIssue
        && cooldownDays > 0
        && previousCoverage === coverageSignature
        && Number.isFinite(updatedMs)
        && (Date.now() - updatedMs) < cooldownDays * DAY_MS
      ) {
        return null
      }

      const truncatedWithoutCursor = coverage.filter(item => item.truncated && !item.nextCursor)
      const statusLines: string[] = []
      if (unfinishedCursors.length > 0) {
        statusLines.push(
          `Security audit reached the ${MAX_ALERT_PAGES}-page cap per run; the next scheduled run will resume from the saved cursor marker above.`,
        )
      }
      if (failedSources.length > 0) {
        statusLines.push(
          `Incomplete security audit coverage: ${failedSources.map(item => `\`${item.source}\` (${item.status})`).join(', ')}.`,
        )
      }
      if (truncatedWithoutCursor.length > 0) {
        statusLines.push(
          `Truncated security audit sources without resumable cursor: ${truncatedWithoutCursor.map(item => `\`${item.source}\``).join(', ')}.`,
        )
      }
      statusLines.push('', `Coverage: ${formatCoverageLine(coverage)}.`)

      return {
        upsertStateIssue: true,
        reason: unfinishedCursors.length > 0
          ? `Security audit paused at page limit; saved cursor for ${unfinishedCursors.map(item => item.source).join(', ')}`
          : `Incomplete security audit coverage (${coverage.filter(item => item.status === 'denied' || item.status === 'error' || item.truncated).map(item => `${item.source}:${item.truncated ? 'truncated' : item.status}`).join(', ')})`,
        title: unfinishedCursors.length > 0
          ? 'Security audit: scan in progress'
          : 'Security audit: incomplete coverage',
        body: buildPreservedStatusIssueBody({
          ...(ctx.stateIssue ? { priorBody: ctx.stateIssue.body } : {}),
          coverageSignature,
          cursorMarkers,
          statusLines,
        }),
      }
    }
    if (resumedFromCursor) {
      return {
        upsertStateIssue: true,
        reason: 'Completed resumed security audit cursor pass; cleared saved cursor for next full scan',
        title: 'Security audit: cursor pass complete',
        body: buildPreservedStatusIssueBody({
          ...(ctx.stateIssue ? { priorBody: ctx.stateIssue.body } : {}),
          coverageSignature,
          cursorMarkers: [],
          statusLines: [
            'Completed scanning remaining pages from the previous pagination cursor with no new actionable alerts.',
            'The next scheduled run will scan from page 1.',
            '',
            `Coverage: ${formatCoverageLine(coverage)}.`,
          ],
        }),
      }
    }
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'Security audit: clean',
          body: `No open security alerts at or above \`${minSeverity}\` severity remain.\n\nCoverage: ${formatCoverageLine(coverage)}.`,
        }
      : null
  }

  // Fingerprint the FULL actionable set so alerts past MAX_ALERTS_IN_CONTEXT still trigger wakes.
  const fingerprint = computeSecurityAlertsFingerprint(actionable)
  const bounded = actionable.slice(0, MAX_ALERTS_IN_CONTEXT)

  if (ctx.stateIssue && cooldownDays > 0 && unfinishedCursors.length === 0) {
    const previousFingerprint = extractStateMarkerValue(ctx.stateIssue.body, FINGERPRINT_MARKER_KEY)
    const updatedMs = ctx.stateIssue.updatedAt ? Date.parse(ctx.stateIssue.updatedAt) : Number.NaN
    const coverageUnchanged = coverageComplete || previousCoverage === coverageSignature
    if (
      previousFingerprint === fingerprint
      && coverageUnchanged
      && Number.isFinite(updatedMs)
      && (Date.now() - updatedMs) < cooldownDays * DAY_MS
    ) {
      if (resumedFromCursor) {
        return {
          upsertStateIssue: true,
          reason: 'Cleared completed pagination cursor after resumed pass matched tracked alerts',
          title: 'Security audit: cursor pass complete',
          body: buildPreservedStatusIssueBody({
            priorBody: ctx.stateIssue.body,
            coverageSignature,
            cursorMarkers: [],
            statusLines: [
              'Completed scanning remaining pages from the previous pagination cursor; tracked alerts are unchanged.',
              'The next scheduled run will scan from page 1.',
              '',
              `Coverage: ${formatCoverageLine(coverage)}.`,
            ],
          }),
        }
      }
      return null
    }
  }

  const desiredTools = ['gh-security-alert', 'pr-list']
  const allowedTools = ctx.allowedTools === undefined
    ? desiredTools
    : desiredTools.filter(name => ctx.allowedTools!.includes(name))
  const canUseAlertTool = allowedTools.includes('gh-security-alert')

  const allowedOutputs: Array<'propose_patch' | 'upsert_issue'> = repoPrivate || unfinishedCursors.length > 0 || resumedFromCursor
    ? ['propose_patch', 'upsert_issue']
    : ['propose_patch']

  const requiredMarkers = [
    `<!-- pulld:state-data:${FINGERPRINT_MARKER_KEY}:${fingerprint} -->`,
    `<!-- pulld:state-data:${COVERAGE_MARKER_KEY}:${coverageSignature} -->`,
    ...cursorMarkers,
  ]

  const promptParts = [
    'Triage the open repository security alerts in `.pulld-context.json`.',
    ...(canUseAlertTool
      ? ['Use `pulld tool gh-security-alert --source <source> --alert-number <n>` when you need full alert metadata.']
      : []),
    'For Dependabot alerts with a safe patched version, propose a minimal verified fix PR whose title and body cite the exact CVE or GHSA advisory ID so Pulld CVE fast-track can verify it.',
    ...(repoPrivate
      ? [
          'For CodeQL findings, fix the root-cause vulnerability with a regression test.',
          'For secret-scanning alerts, never print or commit secret material; document credential rotation steps and propose config/code hardening if applicable.',
          `Update the single tracking issue with \`upsert_issue\` placing these exact markers at the top: ${requiredMarkers.map(m => `\`${m}\``).join(' ')}.`,
          'Include source coverage, aggregate open alert counts, and public Dependabot CVE/GHSA advisory IDs in the issue body, and NEVER write restricted CodeQL rule IDs, CodeQL alert numbers/locations, or Secret Scanning alert identifiers/types into any GitHub issue body; direct security maintainers to GitHub Security alerts for restricted findings.',
        ]
      : [
          'This repository is public: only propose verified Dependabot advisory patches via `propose_patch` and never publish restricted alert details to public issues.',
          ...(unfinishedCursors.length > 0 || resumedFromCursor
            ? [`Update the tracking issue with \`upsert_issue\` using only these exact markers (clearing any completed pagination cursor markers) and aggregate Dependabot status (no restricted alert details): ${requiredMarkers.map(m => `\`${m}\``).join(' ')}.`]
            : []),
        ]),
  ]

  return {
    prompt: promptParts.join(' '),
    context: {
      repoPrivate,
      coverageComplete,
      coverageSignature,
      minSeverity,
      totalActionable: actionable.length,
      fingerprint,
      unfinishedCursors,
      coverage: coverage.map(item => ({
        source: item.source,
        status: item.status,
        openCount: item.openCount,
        ...(item.truncated ? { truncated: true } : {}),
        ...(item.nextCursor ? { nextCursor: item.nextCursor } : {}),
        ...(item.reason !== undefined ? { reason: item.reason } : {}),
      })),
      alerts: bounded.map(alert => ({
        source: alert.source,
        number: alert.number,
        severity: alert.severity,
        identifier: alert.identifier,
        title: alert.title,
        packageOrPath: alert.packageOrPath,
        state: alert.state,
        createdAt: alert.createdAt,
        updatedAt: alert.updatedAt,
        htmlUrl: alert.htmlUrl,
        ...(alert.cveId !== undefined ? { cveId: alert.cveId } : {}),
        ...(alert.ghsaId !== undefined ? { ghsaId: alert.ghsaId } : {}),
        ...(alert.patchedVersion !== undefined ? { patchedVersion: alert.patchedVersion } : {}),
      })),
    },
    allowedTools,
    allowedOutputs,
    priority: 15,
  }
}
