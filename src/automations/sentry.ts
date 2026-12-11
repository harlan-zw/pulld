import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'

export const secrets = ['SENTRY_AUTH_TOKEN'] as const

const DEFAULT_SENTRY_API = 'https://sentry.io/api/0'
const WEEKLY_REFRESH_MS = 7 * 24 * 60 * 60 * 1000
const SENSITIVE_EXTRA_KEY = /token|secret|key|pass|auth|cookie|email|ip|header|session|dsn|signature/i
const ALLOWED_EXTRA_KEYS = new Set([
  'status',
  'statusCode',
  'method',
  'route',
  'code',
  'errno',
  'stage',
  'step',
  'component',
  'feature',
  'service',
  'region',
  'worker',
  'queue',
  'job',
  'attempt',
  'retry',
  'retries',
  'timeout',
  'duration',
  'durationMs',
  'count',
  'total',
  'size',
  'limit',
  'page',
  'version',
  'runtime',
  'environment',
  'platform',
  'arch',
  'nodeVersion',
  'handled',
  'fatal',
])
const EMAIL_PATTERN = /[\w.%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi
const BEARER_OR_JWT_PATTERN = /\b(?:Bearer\s+[\w.~+/=-]{8,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})\b/g
const INLINE_URL_QUERY_PATTERN = /(https?:\/\/[^\s"'<>?#]+)[?#][^\s"'<>]*/gi
const INLINE_URL_CREDS_PATTERN = /(https?:\/\/)[^\s/@"'<>]+@([^\s"'<>]+)/gi
const IPV4_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g
const IPV6_PATTERN = /(?<![\w:])(?:(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|:(?::[0-9a-f]{1,4}){1,7}|(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4})(?![\w:])/gi
const ALLOWED_EVENT_TAG_KEYS = new Set([
  'environment',
  'level',
  'release',
  'runtime',
  'browser',
  'url',
  'transaction',
  'handled',
])

interface SentryToolContext {
  readonly repository?: string
  readonly secrets?: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly fetch?: typeof globalThis.fetch
}

interface SentryIssuePayload {
  readonly id: string
  readonly shortId?: string
  readonly title: string
  readonly culprit?: string
  readonly level?: string
  readonly status?: string
  readonly count?: string
  readonly userCount?: number
  readonly firstSeen?: string
  readonly lastSeen?: string
  readonly permalink?: string
  readonly project?: { readonly slug?: string }
}

interface SentryStackFrame {
  readonly filename?: string
  readonly function?: string
  readonly lineNo?: number
  readonly colNo?: number
  readonly inApp?: boolean
  readonly context_line?: string
  readonly contextLine?: string
  readonly pre_context?: readonly string[]
  readonly preContext?: readonly string[]
  readonly post_context?: readonly string[]
  readonly postContext?: readonly string[]
}

interface SentryEventPayload {
  readonly eventID?: string
  readonly dateCreated?: string
  readonly message?: string
  readonly release?: { readonly version?: string } | string | null
  readonly tags?: ReadonlyArray<{ readonly key?: string, readonly value?: string }>
  readonly context?: Readonly<Record<string, unknown>>
  readonly entries?: ReadonlyArray<{
    readonly type?: string
    readonly data?: {
      readonly values?: ReadonlyArray<{
        readonly type?: string
        readonly value?: string
        readonly stacktrace?: { readonly frames?: readonly SentryStackFrame[] }
      }>
    }
  }>
}

function sentryApiBase(env?: Readonly<Record<string, string>>): string {
  return (env?.SENTRY_API_URL?.trim() || DEFAULT_SENTRY_API).replace(/\/+$/, '')
}

function resolveSentryOrg(ctx: { readonly repository?: string, readonly env?: Readonly<Record<string, string>> }): string {
  return ctx.env?.SENTRY_ORG?.trim() || ctx.repository?.split('/')[0]?.trim() || ''
}

function resolveSentryProjects(ctx: { readonly repository?: string, readonly env?: Readonly<Record<string, string>> }): string[] {
  const multi = ctx.env?.SENTRY_PROJECTS?.trim()
  if (multi) {
    const parsed = multi
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
    if (parsed.length > 0)
      return [...new Set(parsed)]
  }
  const single = ctx.env?.SENTRY_PROJECT?.trim() || ctx.repository?.split('/')[1]?.trim() || ''
  return single ? [single] : []
}

function trimLines(lines: readonly string[] | undefined, limit: number, fromEnd: boolean): string[] {
  if (!Array.isArray(lines) || lines.length === 0)
    return []
  const sliced = fromEnd
    ? lines.slice(-limit)
    : lines.slice(0, limit)
  return sliced
    .filter((line): line is string => typeof line === 'string')
    .map(line => redactEventText(line).slice(0, 240))
}

function redactEventText(raw: string): string {
  return raw
    .replace(INLINE_URL_CREDS_PATTERN, '$1[REDACTED]@$2')
    .replace(INLINE_URL_QUERY_PATTERN, '$1?[REDACTED]')
    .replace(BEARER_OR_JWT_PATTERN, '[REDACTED]')
    .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
    .replace(IPV4_PATTERN, '[REDACTED_IP]')
    .replace(IPV6_PATTERN, match => /\d/.test(match) || (match.match(/:/g)?.length ?? 0) >= 3 ? '[REDACTED_IP]' : match)
}

function sanitizeEventUrl(raw: string): string {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      return parsed.origin
  }
  catch {
    // Non-URL values are omitted to avoid forwarding raw paths or tokens.
  }
  return '[REDACTED_URL]'
}

function sanitizeExtra(extra: Readonly<Record<string, unknown>> | undefined): Record<string, string | number | boolean> {
  if (!extra || typeof extra !== 'object')
    return {}
  const out: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(extra)) {
    if (Object.keys(out).length >= 8)
      break
    if (SENSITIVE_EXTRA_KEY.test(key) || !ALLOWED_EXTRA_KEYS.has(key))
      continue
    if (typeof value === 'string')
      out[key] = redactEventText(value).slice(0, 200)
    else if (typeof value === 'number' || typeof value === 'boolean')
      out[key] = value
  }
  return out
}

function isTrackedInBody(body: string, issue: { readonly id: string, readonly shortId: string }): boolean {
  if (issue.shortId && body.includes(issue.shortId))
    return true
  return issue.id.length > 0 && body.includes(issue.id)
}

function shouldSkipUnchanged(
  issues: ReadonlyArray<{ readonly id: string, readonly shortId: string }>,
  stateIssue: AutomationContext['stateIssue'],
  nowMs: number = Date.now(),
): boolean {
  if (!stateIssue)
    return false
  const updatedMs = stateIssue.updatedAt ? Date.parse(stateIssue.updatedAt) : Number.NaN
  if (!Number.isFinite(updatedMs) || nowMs - updatedMs >= WEEKLY_REFRESH_MS)
    return false
  return issues.every(issue => isTrackedInBody(stateIssue.body, issue))
}

function summarizeEvent(event: SentryEventPayload) {
  const tags = (event.tags ?? [])
    .filter(tag => typeof tag.key === 'string' && ALLOWED_EVENT_TAG_KEYS.has(tag.key) && typeof tag.value === 'string')
    .map(tag => ({
      key: tag.key!,
      value: tag.key === 'url' ? sanitizeEventUrl(tag.value!) : redactEventText(tag.value!),
    }))

  const exceptions = (event.entries ?? [])
    .filter(entry => entry.type === 'exception')
    .flatMap(entry => entry.data?.values ?? [])
    .slice(0, 3)
    .map(ex => ({
      type: redactEventText(ex.type ?? ''),
      value: redactEventText(ex.value ?? ''),
      frames: (ex.stacktrace?.frames ?? []).slice(-12).map((frame) => {
        const contextLine = frame.context_line ?? frame.contextLine
        const preContext = trimLines(frame.pre_context ?? frame.preContext, 3, true)
        const postContext = trimLines(frame.post_context ?? frame.postContext, 3, false)
        return {
          filename: redactEventText(frame.filename ?? ''),
          function: redactEventText(frame.function ?? ''),
          lineNo: frame.lineNo ?? null,
          colNo: frame.colNo ?? null,
          inApp: frame.inApp === true,
          ...(preContext.length > 0 ? { preContext } : {}),
          ...(contextLine ? { contextLine: redactEventText(contextLine).slice(0, 240) } : {}),
          ...(postContext.length > 0 ? { postContext } : {}),
        }
      }),
    }))

  const extra = sanitizeExtra(event.context)

  const rawRelease = typeof event.release === 'string'
    ? event.release
    : (event.release?.version ?? '')

  return {
    eventID: redactEventText(event.eventID ?? ''),
    dateCreated: redactEventText(event.dateCreated ?? ''),
    message: redactEventText(event.message ?? ''),
    release: redactEventText(rawRelease),
    tags,
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
    exceptions,
  }
}

export const tools = {
  'sentry-issue': {
    description: 'Fetch allowlisted triage details, source lines, and stack frames for one Sentry issue.',
    args: {
      issueId: { type: 'string', required: true, description: 'Numeric Sentry issue ID.' },
    },
    secrets: ['SENTRY_AUTH_TOKEN'],
    async run(args: { issueId: string }, ctx: SentryToolContext) {
      if (!/^\d{1,32}$/.test(args.issueId))
        throw new Error('issueId must be a numeric Sentry issue ID.')
      const apiBase = sentryApiBase(ctx.env)
      const org = resolveSentryOrg(ctx)
      const projects = resolveSentryProjects(ctx)
      if (!org || projects.length === 0)
        throw new Error('Sentry issue lookup requires SENTRY_ORG and SENTRY_PROJECT or SENTRY_PROJECTS.')
      const allowedProjects = new Set<string>(projects)
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const headers = { Authorization: `Bearer ${ctx.secrets?.SENTRY_AUTH_TOKEN ?? ''}` }
      const encodedOrg = encodeURIComponent(org)
      const encodedIssueId = encodeURIComponent(args.issueId)

      const issueRes = await fetchFn(`${apiBase}/organizations/${encodedOrg}/issues/${encodedIssueId}/`, { headers })
      if (!issueRes.ok)
        throw new Error(`Sentry issue lookup failed with HTTP ${issueRes.status}.`)

      const issue = await issueRes.json() as SentryIssuePayload
      if (!issue.project?.slug || !allowedProjects.has(issue.project.slug))
        throw new Error(`Sentry issue ${args.issueId} does not belong to an allowed project (${projects.join(', ')}).`)

      const eventRes = await fetchFn(`${apiBase}/organizations/${encodedOrg}/issues/${encodedIssueId}/events/latest/`, { headers })
      if (!eventRes.ok && eventRes.status !== 404)
        throw new Error(`Sentry latest-event lookup failed with HTTP ${eventRes.status}.`)

      const latestEvent = eventRes.ok
        ? summarizeEvent(await eventRes.json() as SentryEventPayload)
        : null

      return {
        issue: {
          id: issue.id,
          shortId: issue.shortId ?? '',
          title: redactEventText(issue.title),
          culprit: redactEventText(issue.culprit ?? ''),
          level: redactEventText(issue.level ?? ''),
          status: redactEventText(issue.status ?? ''),
          count: issue.count ?? '',
          userCount: issue.userCount ?? 0,
          firstSeen: issue.firstSeen ?? '',
          lastSeen: issue.lastSeen ?? '',
          permalink: issue.permalink ?? '',
          project: issue.project?.slug ?? '',
        },
        latestEvent,
      }
    },
  },
} as const

export default async function sentryCheckin(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const apiBase = sentryApiBase(ctx.env)
  const org = resolveSentryOrg(ctx)
  const projects = resolveSentryProjects(ctx)
  if (!org || projects.length === 0)
    throw new Error('Sentry check-in requires SENTRY_ORG and SENTRY_PROJECT or SENTRY_PROJECTS.')

  const fetchFn = ctx.fetch ?? globalThis.fetch
  const headers = { Authorization: `Bearer ${ctx.secrets?.SENTRY_AUTH_TOKEN ?? ''}` }

  const results = await Promise.all(projects.map(async (project) => {
    const res = await fetchFn(
      `${apiBase}/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/?query=is:unresolved&sort=freq&limit=5`,
      { headers },
    )
    if (!res.ok)
      throw new Error(`Sentry check-in for project "${project}" failed with HTTP ${res.status}.`)
    const rows = await res.json() as SentryIssuePayload[]
    return rows.map(row => ({
      project,
      id: row.id,
      shortId: row.shortId ?? '',
      title: redactEventText(row.title),
      count: row.count ?? '',
      culprit: redactEventText(row.culprit ?? ''),
      lastSeen: row.lastSeen ?? '',
      permalink: row.permalink ?? '',
    }))
  }))

  const collected = results.flat()
  if (collected.length === 0) {
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'Sentry check-in: inbox zero',
          body: projects.length > 1
            ? `No unresolved Sentry issues remain across ${projects.length} projects (${projects.join(', ')}).`
            : 'No unresolved Sentry issues remain.',
        }
      : null
  }

  collected.sort((a, b) => Number(b.count || 0) - Number(a.count || 0))
  const issues = collected.slice(0, 8)

  if (shouldSkipUnchanged(issues, ctx.stateIssue))
    return null

  const allowedTools = ctx.allowedTools === undefined || ctx.allowedTools.includes('pr-list')
    ? ['sentry-issue', 'pr-list']
    : ['sentry-issue']

  return {
    prompt: 'Triage the top unresolved Sentry issues in .pulld-context.json. Use `pulld tool sentry-issue --issue-id <id>` to inspect allowlisted stack frames and error metadata, propose a minimal verified fix PR for the highest-impact root cause when practical, and update the tracking issue with `upsert_issue` (include each triaged issue shortId and Sentry permalink).',
    context: {
      org,
      projects,
      issues,
    },
    allowedTools,
    allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
    priority: 10,
  }
}
