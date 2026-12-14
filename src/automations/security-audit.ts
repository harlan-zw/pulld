import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'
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
  readonly status: 'ok' | 'disabled' | 'error'
  readonly openCount: number
  readonly reason?: string
}

interface SecurityToolContext {
  readonly repository?: string
  readonly githubToken?: string
  readonly env?: Readonly<Record<string, string>>
  readonly scriptEnv?: Readonly<Record<string, string>>
  readonly fetch?: typeof globalThis.fetch
  readonly signal?: AbortSignal
}

const ALL_SOURCES: readonly SecurityAlertSource[] = ['dependabot', 'code-scanning', 'secret-scanning']
const DEFAULT_MIN_SEVERITY: SecuritySeverity = 'high'
const DEFAULT_COOLDOWN_DAYS = 7
const DAY_MS = 86_400_000
const MAX_ALERTS_IN_CONTEXT = 20
const DEFAULT_GITHUB_API = 'https://api.github.com'
const FINGERPRINT_MARKER_KEY = 'security-fingerprint'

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

function isFeatureDisabledError(message: string): boolean {
  return /\b(?:403|404)\b|not enabled|must be enabled|disabled for this repository|advanced security must be enabled|resource not accessible/i.test(message)
}

function extractStateMarkerValue(body: string, key: string): string | null {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`<!--\\s*pulld:state-data:${escaped}:([^\\n>]+?)\\s*-->`, 'i').exec(body)
  return match?.[1]?.trim() ?? null
}

function formatCoverageLine(coverage: readonly SecuritySourceCoverage[]): string {
  return coverage
    .map(item => item.status === 'ok'
      ? `${item.source}: ${item.openCount} open`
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
      const token = ctx.githubToken?.trim()
      if (!token)
        throw new Error('gh-security-alert requires GitHub authentication.')

      const apiBase = (ctx.env?.GITHUB_API_URL?.trim() || ctx.scriptEnv?.GITHUB_API_URL?.trim() || DEFAULT_GITHUB_API).replace(/\/+$/, '')
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const url = `${apiBase}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/${args.source}/alerts/${args.alertNumber}`
      const res = await fetchFn(url, {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/vnd.github+json',
          'User-Agent': 'pulld',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })
      if (!res.ok)
        throw new Error(`GitHub ${args.source} alert #${args.alertNumber} lookup failed with HTTP ${res.status}.`)

      const raw = asObj(await res.json())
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

export default async function securityAudit(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const repo = parseRepoSlug(ctx.repository)
  if (!repo)
    throw new Error(`Invalid repository "${ctx.repository}" for security-audit.`)

  const sources = parseEnabledSources(ctx.env?.SECURITY_SOURCES)
  const minSeverity = parseMinSeverity(ctx.env?.SECURITY_MIN_SEVERITY)
  const cooldownDays = parseCooldownDays(ctx.env?.SECURITY_COOLDOWN_DAYS)
  const minRank = SEVERITY_RANK[minSeverity]

  const allAlerts: SecurityAlertSummary[] = []
  const coverage: SecuritySourceCoverage[] = []

  for (const source of sources) {
    const endpoint = `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/${source}/alerts?state=open&per_page=100`
    try {
      const payload = await ctx.gh.json<unknown>(['api', endpoint])
      const normalized = source === 'dependabot'
        ? normalizeDependabotAlerts(payload)
        : source === 'code-scanning'
          ? normalizeCodeScanningAlerts(payload)
          : normalizeSecretScanningAlerts(payload)
      allAlerts.push(...normalized)
      coverage.push({ source, status: 'ok', openCount: normalized.length })
    }
    catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      if (isFeatureDisabledError(message)) {
        coverage.push({ source, status: 'disabled', openCount: 0, reason: asStr(message, 180) })
      }
      else {
        coverage.push({ source, status: 'error', openCount: 0, reason: asStr(message, 180) })
      }
    }
  }

  const okOrDisabled = coverage.some(item => item.status !== 'error')
  if (!okOrDisabled) {
    const detail = coverage.map(item => `${item.source}: ${item.reason ?? 'failed'}`).join('; ')
    throw new Error(`Security audit failed across all configured sources (${detail}).`)
  }

  const actionable = allAlerts
    .filter(alert => SEVERITY_RANK[alert.severity] >= minRank)
    .sort((left, right) => {
      const sevDiff = SEVERITY_RANK[right.severity] - SEVERITY_RANK[left.severity]
      if (sevDiff !== 0)
        return sevDiff
      const srcDiff = SOURCE_RANK[right.source] - SOURCE_RANK[left.source]
      if (srcDiff !== 0)
        return srcDiff
      return left.number - right.number
    })

  if (actionable.length === 0) {
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'Security audit: clean',
          body: `No open security alerts at or above \`${minSeverity}\` severity remain.\n\nCoverage: ${formatCoverageLine(coverage)}.`,
        }
      : null
  }

  const bounded = actionable.slice(0, MAX_ALERTS_IN_CONTEXT)
  const fingerprint = computeSecurityAlertsFingerprint(bounded)

  if (ctx.stateIssue && cooldownDays > 0) {
    const previousFingerprint = extractStateMarkerValue(ctx.stateIssue.body, FINGERPRINT_MARKER_KEY)
    const updatedMs = ctx.stateIssue.updatedAt ? Date.parse(ctx.stateIssue.updatedAt) : Number.NaN
    if (previousFingerprint === fingerprint && Number.isFinite(updatedMs) && (Date.now() - updatedMs) < cooldownDays * DAY_MS)
      return null
  }

  const allowedTools = ctx.allowedTools === undefined || ctx.allowedTools.includes('pr-list')
    ? ['gh-security-alert', 'pr-list']
    : ['gh-security-alert']

  return {
    prompt: [
      'Triage the open repository security alerts in `.pulld-context.json`.',
      'Use `pulld tool gh-security-alert --source <source> --alert-number <n>` when you need full alert metadata.',
      'For Dependabot alerts with a safe patched version, propose a minimal verified fix PR whose title and body cite the exact CVE or GHSA advisory ID so Pulld CVE fast-track can verify it.',
      'For CodeQL findings, fix the root-cause vulnerability with a regression test.',
      'For secret-scanning alerts, never print or commit secret material; document credential rotation steps and propose config/code hardening if applicable.',
      `Update the single tracking issue with \`upsert_issue\` including source coverage, each active alert identifier, and the exact marker \`<!-- pulld:state-data:security-fingerprint:${fingerprint} -->\` at the top of the body.`,
    ].join(' '),
    context: {
      minSeverity,
      totalActionable: actionable.length,
      fingerprint,
      coverage: coverage.map(item => ({
        source: item.source,
        status: item.status,
        openCount: item.openCount,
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
    allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
    priority: 15,
  }
}
