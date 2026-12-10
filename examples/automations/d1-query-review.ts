import type { AutomationContext, AutomationScriptReturn } from 'pulld'

export const secrets = ['CLOUDFLARE_API_TOKEN'] as const

const DEFAULT_CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'
const DEFAULT_READ_ROWS_THRESHOLD = 1_000_000
const DEFAULT_WRITE_ROWS_THRESHOLD = 100_000
const DEFAULT_DURATION_MS_THRESHOLD = 60_000
const DEFAULT_REGRESSION_RATIO = 1.5
const REGRESSION_MIN_READ_ROWS = 10_000
const REGRESSION_MIN_WRITE_ROWS = 1_000
const REGRESSION_MIN_DURATION_MS = 1_000

const D1_QUERIES_GRAPHQL = `
query D1Queries($accountTag: string!, $dateStart: Date!, $dateEnd: Date!, $limit: Int!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      d1QueriesAdaptiveGroups(
        filter: { date_geq: $dateStart, date_leq: $dateEnd }
        limit: $limit
        orderBy: [sum_rowsRead_DESC]
      ) {
        dimensions {
          databaseId
          query
        }
        count
        sum {
          rowsRead
          rowsWritten
          queryDurationMs
        }
        avg {
          rowsRead
          rowsWritten
          queryDurationMs
        }
      }
    }
  }
}
`.trim()

interface CloudflareD1Database {
  uuid: string
  name: string
}

interface CloudflareD1Group {
  dimensions?: {
    databaseId?: string
    query?: string
  }
  count?: number
  sum?: {
    rowsRead?: number
    rowsWritten?: number
    queryDurationMs?: number
    durationMs?: number
  }
  avg?: {
    rowsRead?: number
    rowsWritten?: number
    queryDurationMs?: number
    durationMs?: number
  }
}

interface AggregatedQuery {
  databaseId: string
  databaseName: string
  queryPattern: string
  count: number
  rowsRead: number
  rowsWritten: number
  durationMs: number
}

interface FlaggedD1Query {
  databaseId: string
  databaseName: string
  queryPattern: string
  reasons: string[]
  current: { count: number, rowsRead: number, rowsWritten: number, durationMs: number }
  prior: { count: number, rowsRead: number, rowsWritten: number, durationMs: number }
}

interface ToolRunContext {
  secrets?: Readonly<Record<string, string>>
  env?: Readonly<Record<string, string>>
  fetch?: typeof globalThis.fetch
}

function cloudflareApiBase(env?: Readonly<Record<string, string>>): string {
  return (env?.CLOUDFLARE_API_URL?.trim() || DEFAULT_CLOUDFLARE_API).replace(/\/+$/, '')
}

function resolveAccountId(
  env?: Readonly<Record<string, string>>,
  secretBag?: Readonly<Record<string, string>>,
): string {
  const accountId = env?.CLOUDFLARE_ACCOUNT_ID?.trim() || secretBag?.CLOUDFLARE_ACCOUNT_ID?.trim() || ''
  if (!accountId)
    throw new Error('D1 query review requires CLOUDFLARE_ACCOUNT_ID.')
  return accountId
}

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw?.trim())
    return fallback
  const parsed = Number(raw.trim())
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function buildUtcDateWindows(asOfRaw?: string): {
  current: { start: string, end: string }
  prior: { start: string, end: string }
} {
  const anchor = asOfRaw && /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw.trim())
    ? new Date(`${asOfRaw.trim()}T00:00:00.000Z`)
    : new Date()
  const todayUtcMs = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate())
  const dayMs = 86_400_000
  return {
    current: {
      start: formatUtcDate(new Date(todayUtcMs - 7 * dayMs)),
      end: formatUtcDate(new Date(todayUtcMs - 1 * dayMs)),
    },
    prior: {
      start: formatUtcDate(new Date(todayUtcMs - 14 * dayMs)),
      end: formatUtcDate(new Date(todayUtcMs - 8 * dayMs)),
    },
  }
}

function stripSqlLiterals(rawQuery: string): string {
  return rawQuery
    .replace(/\bX'(?:[0-9a-f]{2})*'/gi, '?')
    .replace(/'(?:''|[^'])*'/g, '\'?\'')
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300)
}

async function listD1Databases(
  apiBase: string,
  accountId: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
): Promise<CloudflareD1Database[]> {
  const databases: CloudflareD1Database[] = []
  for (let page = 1; page <= 10; page++) {
    const res = await fetchFn(
      `${apiBase}/accounts/${encodeURIComponent(accountId)}/d1/database?per_page=100&page=${page}`,
      { headers },
    )
    if (!res.ok)
      throw new Error(`Cloudflare D1 database inventory failed with HTTP ${res.status}.`)
    const payload = await res.json() as {
      success?: boolean
      result?: CloudflareD1Database[]
      result_info?: { total_pages?: number }
    }
    if (payload.success === false)
      throw new Error('Cloudflare D1 database inventory returned an API error.')
    const rows = payload.result ?? []
    databases.push(...rows)
    const totalPages = payload.result_info?.total_pages ?? 1
    if (page >= totalPages || rows.length === 0)
      break
  }
  return databases
}

async function queryD1AnalyticsWindow(
  apiBase: string,
  accountId: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  window: { start: string, end: string },
  limit = 200,
): Promise<CloudflareD1Group[]> {
  const res = await fetchFn(`${apiBase}/graphql`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: D1_QUERIES_GRAPHQL,
      variables: {
        accountTag: accountId,
        dateStart: window.start,
        dateEnd: window.end,
        limit,
      },
    }),
  })
  if (!res.ok)
    throw new Error(`Cloudflare D1 GraphQL query failed with HTTP ${res.status}.`)
  const payload = await res.json() as {
    errors?: Array<{ message?: string }>
    data?: {
      viewer?: {
        accounts?: Array<{ d1QueriesAdaptiveGroups?: CloudflareD1Group[] }>
      }
    }
  }
  if (Array.isArray(payload.errors) && payload.errors.length > 0)
    throw new Error(`Cloudflare D1 GraphQL error: ${payload.errors[0]?.message ?? 'unknown error'}.`)
  return payload.data?.viewer?.accounts?.[0]?.d1QueriesAdaptiveGroups ?? []
}

function aggregateGroups(
  groups: readonly CloudflareD1Group[],
  dbNameById: ReadonlyMap<string, string>,
  allowedIds: ReadonlySet<string>,
): Map<string, AggregatedQuery> {
  const map = new Map<string, AggregatedQuery>()
  for (const group of groups) {
    const databaseId = group.dimensions?.databaseId?.trim() ?? ''
    if (!databaseId || !allowedIds.has(databaseId))
      continue
    const queryPattern = stripSqlLiterals(group.dimensions?.query ?? '')
    if (!queryPattern)
      continue
    const key = `${databaseId}\0${queryPattern}`
    const count = Number(group.count ?? 0)
    const rowsRead = Number(group.sum?.rowsRead ?? 0)
    const rowsWritten = Number(group.sum?.rowsWritten ?? 0)
    const durationMs = Number(group.sum?.queryDurationMs ?? group.sum?.durationMs ?? 0)
    const existing = map.get(key)
    if (existing) {
      existing.count += count
      existing.rowsRead += rowsRead
      existing.rowsWritten += rowsWritten
      existing.durationMs += durationMs
    }
    else {
      map.set(key, {
        databaseId,
        databaseName: dbNameById.get(databaseId) ?? databaseId,
        queryPattern,
        count,
        rowsRead,
        rowsWritten,
        durationMs,
      })
    }
  }
  return map
}

export const tools = {
  'cf-d1-query-summary': {
    description: 'Fetch Cloudflare D1 GraphQL query aggregates for one database with SQL literals stripped.',
    args: {
      databaseId: { type: 'string', required: true, description: 'Cloudflare D1 database UUID.' },
      days: { type: 'int', required: false, min: 1, max: 30, description: 'Trailing complete UTC days (1-30, default 7).' },
    },
    secrets: ['CLOUDFLARE_API_TOKEN'],
    async run(args: { databaseId: string, days?: number }, ctx: ToolRunContext) {
      const apiBase = cloudflareApiBase(ctx.env)
      const accountId = resolveAccountId(ctx.env, ctx.secrets)
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const headers = { Authorization: `Bearer ${ctx.secrets?.CLOUDFLARE_API_TOKEN ?? ''}` }
      const days = typeof args.days === 'number' && Number.isSafeInteger(args.days) && args.days >= 1 && args.days <= 30
        ? args.days
        : 7
      const now = new Date()
      const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      const window = {
        start: formatUtcDate(new Date(todayUtcMs - days * 86_400_000)),
        end: formatUtcDate(new Date(todayUtcMs - 86_400_000)),
      }
      const groups = await queryD1AnalyticsWindow(apiBase, accountId, headers, fetchFn, window, 200)
      const targetId = args.databaseId.trim()
      const rows = [...aggregateGroups(groups, new Map([[targetId, targetId]]), new Set([targetId])).values()]
        .sort((a, b) => b.rowsRead - a.rowsRead)
        .slice(0, 25)
      return { databaseId: targetId, window, queries: rows }
    },
  },
} as const

export default async function d1QueryReview(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const apiBase = cloudflareApiBase(ctx.env)
  const accountId = resolveAccountId(ctx.env, ctx.secrets)
  const fetchFn = ctx.fetch ?? globalThis.fetch
  const headers = { Authorization: `Bearer ${ctx.secrets?.CLOUDFLARE_API_TOKEN ?? ''}` }

  const readRowsThreshold = parsePositiveNumber(ctx.env?.D1_READ_ROWS_THRESHOLD, DEFAULT_READ_ROWS_THRESHOLD)
  const writeRowsThreshold = parsePositiveNumber(ctx.env?.D1_WRITE_ROWS_THRESHOLD, DEFAULT_WRITE_ROWS_THRESHOLD)
  const durationMsThreshold = parsePositiveNumber(ctx.env?.D1_DURATION_MS_THRESHOLD, DEFAULT_DURATION_MS_THRESHOLD)
  const regressionRatio = parsePositiveNumber(ctx.env?.D1_REGRESSION_RATIO, DEFAULT_REGRESSION_RATIO)

  const allDatabases = await listD1Databases(apiBase, accountId, headers, fetchFn)
  const explicitFilter = ctx.env?.D1_DATABASE_IDS?.trim()
    ? new Set(ctx.env.D1_DATABASE_IDS.split(',').map(item => item.trim()).filter(Boolean))
    : null

  const scopedDatabases = allDatabases.filter((db) => {
    if (explicitFilter)
      return explicitFilter.has(db.uuid) || explicitFilter.has(db.name)
    return !/(?:^|[-_])(?:preview|dev|local|staging)(?:$|[-_])/i.test(db.name)
  })

  if (scopedDatabases.length === 0) {
    return ctx.stateIssue
      ? { closeStateIssue: true, title: 'D1 query review: no scoped databases', body: 'No matching production D1 databases were found.' }
      : null
  }

  const dbNameById = new Map(scopedDatabases.map(db => [db.uuid, db.name]))
  const allowedIds = new Set(scopedDatabases.map(db => db.uuid))
  const windows = buildUtcDateWindows(ctx.env?.D1_AS_OF_DATE)

  const [currentGroups, priorGroups] = await Promise.all([
    queryD1AnalyticsWindow(apiBase, accountId, headers, fetchFn, windows.current),
    queryD1AnalyticsWindow(apiBase, accountId, headers, fetchFn, windows.prior),
  ])

  const currentMap = aggregateGroups(currentGroups, dbNameById, allowedIds)
  const priorMap = aggregateGroups(priorGroups, dbNameById, allowedIds)

  const flagged: FlaggedD1Query[] = []
  for (const [key, current] of currentMap.entries()) {
    const prior = priorMap.get(key) ?? {
      databaseId: current.databaseId,
      databaseName: current.databaseName,
      queryPattern: current.queryPattern,
      count: 0,
      rowsRead: 0,
      rowsWritten: 0,
      durationMs: 0,
    }
    const reasons: string[] = []
    if (current.rowsRead >= readRowsThreshold)
      reasons.push(`high-rows-read (${current.rowsRead})`)
    if (current.rowsWritten >= writeRowsThreshold)
      reasons.push(`high-rows-written (${current.rowsWritten})`)
    if (current.durationMs >= durationMsThreshold)
      reasons.push(`high-duration-ms (${Math.round(current.durationMs)})`)

    if (prior.rowsRead > 0 && current.rowsRead >= REGRESSION_MIN_READ_ROWS && current.rowsRead / prior.rowsRead >= regressionRatio)
      reasons.push(`rows-read-regression (${(current.rowsRead / prior.rowsRead).toFixed(2)}x)`)
    if (prior.rowsWritten > 0 && current.rowsWritten >= REGRESSION_MIN_WRITE_ROWS && current.rowsWritten / prior.rowsWritten >= regressionRatio)
      reasons.push(`rows-written-regression (${(current.rowsWritten / prior.rowsWritten).toFixed(2)}x)`)
    if (prior.durationMs > 0 && current.durationMs >= REGRESSION_MIN_DURATION_MS && current.durationMs / prior.durationMs >= regressionRatio)
      reasons.push(`duration-regression (${(current.durationMs / prior.durationMs).toFixed(2)}x)`)

    if (reasons.length > 0) {
      flagged.push({
        databaseId: current.databaseId,
        databaseName: current.databaseName,
        queryPattern: current.queryPattern,
        reasons,
        current: {
          count: current.count,
          rowsRead: current.rowsRead,
          rowsWritten: current.rowsWritten,
          durationMs: Math.round(current.durationMs),
        },
        prior: {
          count: prior.count,
          rowsRead: prior.rowsRead,
          rowsWritten: prior.rowsWritten,
          durationMs: Math.round(prior.durationMs),
        },
      })
    }
  }

  flagged.sort((a, b) => (b.current.rowsRead - a.current.rowsRead) || (b.current.durationMs - a.current.durationMs))

  if (flagged.length === 0) {
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'D1 query review: query costs healthy',
          body: `All ${scopedDatabases.length} scoped D1 databases are within cost and 7-day regression thresholds.`,
        }
      : null
  }

  return {
    prompt: [
      'Review the high-cost and regressed Cloudflare D1 queries in `.pulld-context.json` (SQL literals have been stripped; keep production read-only).',
      'Use `pulld tool cf-d1-query-summary --database-id <uuid>` to drill into a specific database if needed.',
      'Trace expensive queries to source code, schema, and indexes, verify improved plans locally with fixtures, propose a minimal verified fix PR when practical, and update the tracking issue.',
    ].join(' '),
    context: {
      windows,
      databases: scopedDatabases.map(db => ({ uuid: db.uuid, name: db.name })),
      flaggedQueries: flagged.slice(0, 20).map(item => ({
        databaseId: item.databaseId,
        databaseName: item.databaseName,
        queryPattern: item.queryPattern,
        reasons: item.reasons,
        current: item.current,
        prior: item.prior,
      })),
    },
    allowedTools: ['cf-d1-query-summary'],
    allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
    priority: 5,
  }
}
