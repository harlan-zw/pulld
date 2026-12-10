import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'
import { createHash } from 'node:crypto'

export const secrets = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'] as const

const DEFAULT_CLOUDFLARE_API = 'https://api.cloudflare.com/client/v4'
const DEFAULT_READ_ROWS_THRESHOLD = 1_000_000
const DEFAULT_WRITE_ROWS_THRESHOLD = 100_000
const DEFAULT_DURATION_MS_THRESHOLD = 60_000
const DEFAULT_REGRESSION_RATIO = 1.5
const REGRESSION_MIN_READ_ROWS = 10_000
const REGRESSION_MIN_WRITE_ROWS = 1_000
const REGRESSION_MIN_DURATION_MS = 1_000
const NON_PROD_DATABASE_NAME_PATTERN = /(?:^|[-_])(?:preview|dev|local|staging)(?:$|[-_])/i
const D1_LIST_PER_PAGE = 100
const MAX_D1_LIST_PAGES = 50
const DEFAULT_GRAPHQL_MAX_REQUESTS_PER_WINDOW = 240
const DEFAULT_GRAPHQL_WINDOW_MS = 300_000
const MAX_GRAPHQL_RETRIES = 5
const MAX_RETRY_DELAY_MS = 60_000
const DEFAULT_FLEET_TIME_BUDGET_MS = 45_000
const D1_SWEEP_MARKER_PREFIX = '<!-- pulld:d1-sweep:v2:'
const MAX_SWEEP_AGE_DAYS = 7
const MAX_STATE_ISSUE_BODY_CHARS = 15_000
const STATE_ISSUE_TRUNCATION_THRESHOLD = 11_900

const D1_GROUP_FIELDS = `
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
`

const D1_SINGLE_WINDOW_GRAPHQL = `
query D1QueriesWindow($accountTag: string!, $databaseId: string!, $dateStart: Date!, $dateEnd: Date!, $limit: uint64!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      byRowsRead: d1QueriesAdaptiveGroups(
        filter: { date_geq: $dateStart, date_leq: $dateEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsRead_DESC]
      ) {${D1_GROUP_FIELDS}      }
      byRowsWritten: d1QueriesAdaptiveGroups(
        filter: { date_geq: $dateStart, date_leq: $dateEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsWritten_DESC]
      ) {${D1_GROUP_FIELDS}      }
      byDuration: d1QueriesAdaptiveGroups(
        filter: { date_geq: $dateStart, date_leq: $dateEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_queryDurationMs_DESC]
      ) {${D1_GROUP_FIELDS}      }
    }
  }
}
`.trim()

const D1_DUAL_WINDOW_GRAPHQL = `
query D1QueriesDualWindow(
  $accountTag: string!
  $databaseId: string!
  $currentStart: Date!
  $currentEnd: Date!
  $priorStart: Date!
  $priorEnd: Date!
  $limit: uint64!
) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      currentByRowsRead: d1QueriesAdaptiveGroups(
        filter: { date_geq: $currentStart, date_leq: $currentEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsRead_DESC]
      ) {${D1_GROUP_FIELDS}      }
      currentByRowsWritten: d1QueriesAdaptiveGroups(
        filter: { date_geq: $currentStart, date_leq: $currentEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsWritten_DESC]
      ) {${D1_GROUP_FIELDS}      }
      currentByDuration: d1QueriesAdaptiveGroups(
        filter: { date_geq: $currentStart, date_leq: $currentEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_queryDurationMs_DESC]
      ) {${D1_GROUP_FIELDS}      }
      priorByRowsRead: d1QueriesAdaptiveGroups(
        filter: { date_geq: $priorStart, date_leq: $priorEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsRead_DESC]
      ) {${D1_GROUP_FIELDS}      }
      priorByRowsWritten: d1QueriesAdaptiveGroups(
        filter: { date_geq: $priorStart, date_leq: $priorEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_rowsWritten_DESC]
      ) {${D1_GROUP_FIELDS}      }
      priorByDuration: d1QueriesAdaptiveGroups(
        filter: { date_geq: $priorStart, date_leq: $priorEnd, databaseId: $databaseId }
        limit: $limit
        orderBy: [sum_queryDurationMs_DESC]
      ) {${D1_GROUP_FIELDS}      }
    }
  }
}
`.trim()

const UNAMBIGUOUS_IDENT_PREV_KEYWORDS = new Set([
  'JOIN',
  'INTO',
  'UPDATE',
  'TABLE',
  'INDEX',
  'VIEW',
  'TRIGGER',
  'COLUMN',
  'CONSTRAINT',
  'REFERENCES',
  'PRAGMA',
  'AS',
])

const SQL_CLAUSE_PAREN_PREFIXES = new Set([
  'SELECT',
  'WHERE',
  'AND',
  'OR',
  'NOT',
  'IN',
  'EXISTS',
  'FROM',
  'JOIN',
  'ON',
  'USING',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'VALUES',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'AS',
])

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
  signal?: AbortSignal
}

type SqlToken
  = | { kind: 'space', text: ' ' }
    | { kind: 'word', text: string, upper: string }
    | { kind: 'double-quoted', text: string }
    | { kind: 'quoted-ident', text: string }
    | { kind: 'literal', text: string }
    | { kind: 'punct', text: string }

function cloudflareApiBase(env?: Readonly<Record<string, string>>): string {
  return (env?.CLOUDFLARE_API_URL?.trim() || DEFAULT_CLOUDFLARE_API).replace(/\/+$/, '')
}

function resolveAccountId(
  env?: Readonly<Record<string, string>>,
  secretBag?: Readonly<Record<string, string>>,
): string {
  const accountId = secretBag?.CLOUDFLARE_ACCOUNT_ID?.trim() || env?.CLOUDFLARE_ACCOUNT_ID?.trim() || ''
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

function parseCsvList(raw: string | undefined): string[] {
  if (!raw?.trim())
    return []
  return raw.split(',').map(item => item.trim()).filter(Boolean)
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function resolveAnchorUtcMs(asOfRaw?: string): number {
  const anchor = asOfRaw && /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw.trim())
    ? new Date(`${asOfRaw.trim()}T00:00:00.000Z`)
    : new Date()
  return Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate())
}

function buildUtcDateWindows(asOfRaw?: string): {
  current: { start: string, end: string }
  prior: { start: string, end: string }
} {
  const todayUtcMs = resolveAnchorUtcMs(asOfRaw)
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

function findNonSpaceTokenIndex(tokens: readonly SqlToken[], startIdx: number, step: -1 | 1): number {
  for (let idx = startIdx; idx >= 0 && idx < tokens.length; idx += step) {
    if (tokens[idx]!.kind !== 'space')
      return idx
  }
  return -1
}

function isInsideFunctionCallArgs(tokens: readonly SqlToken[], index: number): boolean {
  let depth = 0
  for (let idx = index - 1; idx >= 0; idx--) {
    const token = tokens[idx]!
    if (token.kind === 'punct' && token.text === ')') {
      depth++
      continue
    }
    if (token.kind === 'punct' && token.text === '(') {
      if (depth > 0) {
        depth--
        continue
      }
      const beforeParenIdx = findNonSpaceTokenIndex(tokens, idx - 1, -1)
      const beforeParen = beforeParenIdx >= 0 ? tokens[beforeParenIdx] : undefined
      return beforeParen?.kind === 'word' && !SQL_CLAUSE_PAREN_PREFIXES.has(beforeParen.upper)
    }
  }
  return false
}

function isUnambiguousDoubleQuotedIdentifier(tokens: readonly SqlToken[], index: number): boolean {
  const prevIdx = findNonSpaceTokenIndex(tokens, index - 1, -1)
  const nextIdx = findNonSpaceTokenIndex(tokens, index + 1, 1)
  const prev = prevIdx >= 0 ? tokens[prevIdx] : undefined
  const next = nextIdx >= 0 ? tokens[nextIdx] : undefined

  // Qualified identifiers: schema."table", table."col", "table".col
  if (prev?.kind === 'punct' && prev.text === '.')
    return true
  if (next?.kind === 'punct' && next.text === '.')
    return true

  if (prev?.kind === 'word') {
    if (UNAMBIGUOUS_IDENT_PREV_KEYWORDS.has(prev.upper))
      return true

    // FROM "table" in SELECT/DELETE/UPDATE clauses, excluding IS [NOT] DISTINCT FROM "val" and function calls like TRIM(... FROM "val").
    if (prev.upper === 'FROM') {
      const prev2Idx = findNonSpaceTokenIndex(tokens, prevIdx - 1, -1)
      const prev2 = prev2Idx >= 0 ? tokens[prev2Idx] : undefined
      if (prev2?.kind === 'word' && prev2.upper === 'DISTINCT')
        return false
      if (isInsideFunctionCallArgs(tokens, prevIdx))
        return false
      return true
    }

    // ALTER TABLE ... RENAME TO "new_name"
    if (prev.upper === 'TO') {
      const prev2Idx = findNonSpaceTokenIndex(tokens, prevIdx - 1, -1)
      const prev2 = prev2Idx >= 0 ? tokens[prev2Idx] : undefined
      if (prev2?.kind === 'word' && prev2.upper === 'RENAME')
        return true
    }

    // UPDATE "t" SET "col" = ?
    if (prev.upper === 'SET' && next?.kind === 'punct' && next.text === '=')
      return true

    // CREATE/DROP TABLE IF [NOT] EXISTS "t"
    if (prev.upper === 'EXISTS') {
      const prev2Idx = findNonSpaceTokenIndex(tokens, prevIdx - 1, -1)
      const prev2 = prev2Idx >= 0 ? tokens[prev2Idx] : undefined
      if (prev2?.kind === 'word' && (prev2.upper === 'IF' || prev2.upper === 'NOT'))
        return true
    }
  }

  return false
}

/**
 * Tokenizes SQLite text to remove comments and strip string, blob, numeric, and
 * value-position double-quoted literals so customer values never enter agent context or GitHub issues.
 */
export function stripSqlLiterals(rawQuery: string): string {
  const tokens: SqlToken[] = []
  let i = 0
  const len = rawQuery.length

  const isIdentStart = (ch: string): boolean => /[A-Z_$]/i.test(ch)
  const isIdentCont = (ch: string): boolean => /\w|\$/.test(ch)
  const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
  const isHex = (ch: string): boolean => /[0-9a-f]/i.test(ch)
  const pushSpace = (): void => {
    if (tokens.length > 0 && tokens[tokens.length - 1]!.kind !== 'space')
      tokens.push({ kind: 'space', text: ' ' })
  }

  while (i < len) {
    const ch = rawQuery[i]!
    const next = rawQuery[i + 1] ?? ''

    // Whitespace
    if (/\s/.test(ch)) {
      pushSpace()
      i++
      continue
    }

    // Line comment: -- ...
    if (ch === '-' && next === '-') {
      i += 2
      while (i < len && rawQuery[i] !== '\n')
        i++
      pushSpace()
      continue
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(rawQuery[i] === '*' && rawQuery[i + 1] === '/'))
        i++
      i = Math.min(len, i + 2)
      pushSpace()
      continue
    }

    // Blob literal: X'...' or x'...'
    if ((ch === 'X' || ch === 'x') && next === '\'') {
      i += 2
      while (i < len) {
        if (rawQuery[i] === '\'' && rawQuery[i + 1] === '\'') {
          i += 2
          continue
        }
        if (rawQuery[i] === '\'') {
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'literal', text: '?' })
      continue
    }

    // Single-quoted string literal: '...' (with '' escapes)
    if (ch === '\'') {
      i++
      while (i < len) {
        if (rawQuery[i] === '\'' && rawQuery[i + 1] === '\'') {
          i += 2
          continue
        }
        if (rawQuery[i] === '\'') {
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'literal', text: '\'?\'' })
      continue
    }

    // Double-quoted token: SQLite accepts "..." as a string literal in DML unless in an unambiguous identifier position.
    if (ch === '"') {
      const start = i
      i++
      while (i < len) {
        if (rawQuery[i] === '"' && rawQuery[i + 1] === '"') {
          i += 2
          continue
        }
        if (rawQuery[i] === '"') {
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'double-quoted', text: rawQuery.slice(start, i) })
      continue
    }

    // Backtick and bracket quoted identifiers: `ident`, [ident]
    if (ch === '`') {
      const start = i
      i++
      while (i < len) {
        if (rawQuery[i] === '`' && rawQuery[i + 1] === '`') {
          i += 2
          continue
        }
        if (rawQuery[i] === '`') {
          i++
          break
        }
        i++
      }
      tokens.push({ kind: 'quoted-ident', text: rawQuery.slice(start, i) })
      continue
    }
    if (ch === '[') {
      const start = i
      i++
      while (i < len && rawQuery[i] !== ']')
        i++
      if (i < len)
        i++
      tokens.push({ kind: 'quoted-ident', text: rawQuery.slice(start, i) })
      continue
    }

    // Numeric literal: 0xHEX, decimals, scientific notation, and SQLite underscore separators
    if (isDigit(ch) || (ch === '.' && isDigit(next))) {
      const consumeDigits = (predicate: (c: string) => boolean): void => {
        while (i < len) {
          const cur = rawQuery[i]!
          if (predicate(cur)) {
            i++
            continue
          }
          if (cur === '_' && predicate(rawQuery[i + 1] ?? '')) {
            i += 2
            continue
          }
          break
        }
      }
      if (ch === '0' && (next === 'x' || next === 'X')) {
        i += 2
        consumeDigits(isHex)
      }
      else {
        consumeDigits(isDigit)
        if (rawQuery[i] === '.' && isDigit(rawQuery[i + 1] ?? '')) {
          i++
          consumeDigits(isDigit)
        }
        if (rawQuery[i] === 'e' || rawQuery[i] === 'E') {
          let expIdx = i + 1
          if (rawQuery[expIdx] === '+' || rawQuery[expIdx] === '-')
            expIdx++
          if (isDigit(rawQuery[expIdx] ?? '')) {
            i = expIdx
            consumeDigits(isDigit)
          }
        }
      }
      tokens.push({ kind: 'literal', text: '?' })
      continue
    }

    // Unquoted identifier or keyword
    if (isIdentStart(ch)) {
      const start = i
      i++
      while (i < len && isIdentCont(rawQuery[i]!))
        i++
      const word = rawQuery.slice(start, i)
      tokens.push({ kind: 'word', text: word, upper: word.toUpperCase() })
      continue
    }

    tokens.push({ kind: 'punct', text: ch })
    i++
  }

  const out: string[] = []
  for (let idx = 0; idx < tokens.length; idx++) {
    const token = tokens[idx]!
    if (token.kind === 'double-quoted') {
      out.push(isUnambiguousDoubleQuotedIdentifier(tokens, idx) ? token.text : '?')
    }
    else {
      out.push(token.text)
    }
  }

  return out.join('').trim().slice(0, 300)
}

interface D1InventoryResult {
  databases: CloudflareD1Database[]
  truncated: boolean
}

interface GraphqlPacer {
  waitTurn: (deadlineMs?: number, signal?: AbortSignal) => Promise<boolean>
}

interface CloudflareGraphqlAccountPayload {
  d1QueriesAdaptiveGroups?: CloudflareD1Group[]
  byRowsRead?: CloudflareD1Group[]
  byRowsWritten?: CloudflareD1Group[]
  byDuration?: CloudflareD1Group[]
  currentByRowsRead?: CloudflareD1Group[]
  currentByRowsWritten?: CloudflareD1Group[]
  currentByDuration?: CloudflareD1Group[]
  priorByRowsRead?: CloudflareD1Group[]
  priorByRowsWritten?: CloudflareD1Group[]
  priorByDuration?: CloudflareD1Group[]
}

function createAbortError(message = 'Operation aborted.'): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(createAbortError())
  if (ms <= 0)
    return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(createAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function parseRetryAfterMs(headerValue: string | null, attempt: number): number {
  const fallback = Math.min(MAX_RETRY_DELAY_MS, 1000 * (2 ** attempt))
  if (!headerValue?.trim())
    return fallback
  const trimmed = headerValue.trim()
  if (/^\d+(?:\.\d+)?$/.test(trimmed))
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, Math.round(Number(trimmed) * 1000)))
  const parsedDate = Date.parse(trimmed)
  if (Number.isFinite(parsedDate))
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, parsedDate - Date.now()))
  return fallback
}

interface D1SweepCursorState {
  seq: number
  asOfDate: string
  fleetKey: string
  clean: boolean
  cursor: string
}

interface ParsedD1SweepHistory {
  latestSeq: number
  activeSweep: D1SweepCursorState | null
  hasCommentMarkers: boolean
}

function buildD1FleetKey(input: {
  databaseUuids: readonly string[]
  thresholds: { readRows: number, writeRows: number, durationMs: number, regressionRatio: number }
}): string {
  return createHash('sha256')
    .update(JSON.stringify(input))
    .digest('hex')
    .slice(0, 16)
}

function formatD1SweepMarker(seq: number, asOfDate: string, fleetKey: string, clean: boolean, cursor: string): string {
  return `${D1_SWEEP_MARKER_PREFIX}${seq}:${asOfDate}:${fleetKey}:${clean ? 'clean' : 'dirty'}:${cursor} -->`
}

function formatD1SweepClearMarker(seq: number): string {
  return `${D1_SWEEP_MARKER_PREFIX}${seq}:clear -->`
}

function parseD1SweepHistory(stateIssue: { body?: string, comments?: ReadonlyArray<{ body?: string }> } | null | undefined): ParsedD1SweepHistory {
  if (!stateIssue)
    return { latestSeq: 0, activeSweep: null, hasCommentMarkers: false }

  let latestSeq = 0
  let activeSweep: D1SweepCursorState | null = null
  let hasCommentMarkers = false

  const scanText = (text: string | undefined, isComment: boolean): void => {
    if (!text)
      return
    const cursorPattern = /<!--\s*pulld:d1-sweep:v2:(\d+):(\d{4}-\d{2}-\d{2}):([0-9a-f]{16}):(clean|dirty):([\w.-]+)\s*-->/gi
    for (const match of text.matchAll(cursorPattern)) {
      const seq = Number(match[1])
      if (!Number.isSafeInteger(seq) || seq < 1)
        continue
      if (isComment)
        hasCommentMarkers = true
      if (seq >= latestSeq) {
        latestSeq = seq
        activeSweep = {
          seq,
          asOfDate: match[2]!,
          fleetKey: match[3]!.toLowerCase(),
          clean: match[4]!.toLowerCase() === 'clean',
          cursor: match[5]!.trim(),
        }
      }
    }
    const clearPattern = /<!--\s*pulld:d1-sweep:v2:(\d+):clear\s*-->/gi
    for (const match of text.matchAll(clearPattern)) {
      const seq = Number(match[1])
      if (!Number.isSafeInteger(seq) || seq < 1)
        continue
      if (isComment)
        hasCommentMarkers = true
      if (seq >= latestSeq) {
        latestSeq = seq
        activeSweep = null
      }
    }
  }

  scanText(stateIssue.body, false)
  for (const comment of stateIssue.comments ?? [])
    scanText(comment.body, true)

  return { latestSeq, activeSweep, hasCommentMarkers }
}

function stripD1SweepMarkers(body: string): string {
  return body
    .replace(/<!--\s*pulld:d1-sweep:v[12]:[^\n>]+-->/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function isStateIssueBodyPotentiallyTruncated(body: string | undefined): boolean {
  if (!body)
    return false
  return body.endsWith('...[truncated]') || body.length >= STATE_ISSUE_TRUNCATION_THRESHOLD
}

function sanitizeCursorToken(raw: string): string {
  return raw.replace(/[^\w.-]/g, '')
}

async function fetchWithDeadline(
  fetchFn: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  deadlineMs?: number,
  signal?: AbortSignal,
): Promise<
  | { status: 'ok', response: Response, payloadPromise: () => Promise<unknown>, cleanup: () => void }
  | { status: 'budget_exceeded' }
> {
  if (signal?.aborted)
    throw createAbortError()

  if (deadlineMs === undefined) {
    const response = await fetchFn(url, signal ? { ...init, signal } : init)
    return { status: 'ok', response, payloadPromise: () => response.json(), cleanup: () => {} }
  }

  const remainingMs = deadlineMs - Date.now()
  if (remainingMs <= 0)
    return { status: 'budget_exceeded' }

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let resolveTimeout!: () => void
  const onParentAbort = (): void => {
    controller.abort()
  }
  signal?.addEventListener('abort', onParentAbort, { once: true })
  const timeoutPromise = new Promise<'budget_exceeded'>((resolve) => {
    resolveTimeout = () => resolve('budget_exceeded')
    timer = setTimeout(() => {
      controller.abort()
      resolve('budget_exceeded')
    }, remainingMs)
    timer.unref?.()
  })
  const clearDeadlineTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    signal?.removeEventListener('abort', onParentAbort)
  }

  try {
    const responseOutcome = await Promise.race([
      fetchFn(url, { ...init, signal: controller.signal }).then(
        response => ({ status: 'ok' as const, response }),
        (error: unknown) => {
          if (signal?.aborted)
            throw createAbortError()
          if (controller.signal.aborted)
            return { status: 'budget_exceeded' as const }
          throw error
        },
      ),
      timeoutPromise.then(() => ({ status: 'budget_exceeded' as const })),
    ])
    if (responseOutcome.status === 'budget_exceeded') {
      clearDeadlineTimer()
      return { status: 'budget_exceeded' }
    }
    const { response } = responseOutcome
    return {
      status: 'ok',
      response,
      cleanup: clearDeadlineTimer,
      payloadPromise: async () => {
        try {
          if (signal?.aborted)
            throw createAbortError()
          if (Date.now() >= deadlineMs) {
            controller.abort()
            resolveTimeout()
            throw new Error('__D1_BUDGET_EXCEEDED__')
          }
          const jsonOutcome = await Promise.race([
            response.json().then(
              data => ({ status: 'ok' as const, data }),
              (error: unknown) => {
                if (signal?.aborted)
                  throw createAbortError()
                if (controller.signal.aborted)
                  return { status: 'budget_exceeded' as const }
                throw error
              },
            ),
            timeoutPromise.then(() => ({ status: 'budget_exceeded' as const })),
          ])
          if (jsonOutcome.status === 'budget_exceeded')
            throw new Error('__D1_BUDGET_EXCEEDED__')
          return jsonOutcome.data
        }
        finally {
          clearDeadlineTimer()
        }
      },
    }
  }
  catch (error) {
    clearDeadlineTimer()
    throw error
  }
}

function createGraphqlPacer(env?: Readonly<Record<string, string>>): GraphqlPacer {
  const maxRequests = Math.max(1, Math.floor(parsePositiveNumber(env?.D1_GRAPHQL_MAX_REQUESTS_PER_WINDOW, DEFAULT_GRAPHQL_MAX_REQUESTS_PER_WINDOW)))
  const windowMs = Math.max(1, Math.floor(parsePositiveNumber(env?.D1_GRAPHQL_WINDOW_MS, DEFAULT_GRAPHQL_WINDOW_MS)))
  const minIntervalRaw = env?.D1_GRAPHQL_MIN_INTERVAL_MS?.trim()
  const minIntervalParsed = minIntervalRaw ? Number(minIntervalRaw) : 0
  const minIntervalMs = Number.isFinite(minIntervalParsed) && minIntervalParsed > 0 ? minIntervalParsed : 0
  const timestamps: number[] = []
  let lastRequestAt = 0

  return {
    async waitTurn(deadlineMs?: number, signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted)
        throw createAbortError()
      const now = Date.now()
      if (deadlineMs !== undefined && now >= deadlineMs)
        return false

      if (minIntervalMs > 0 && lastRequestAt > 0) {
        const sinceLast = now - lastRequestAt
        if (sinceLast < minIntervalMs) {
          const intervalWaitMs = minIntervalMs - sinceLast
          if (deadlineMs !== undefined && now + intervalWaitMs >= deadlineMs)
            return false
          await sleep(intervalWaitMs, signal)
        }
      }

      const afterInterval = Date.now()
      if (deadlineMs !== undefined && afterInterval >= deadlineMs)
        return false
      while (timestamps.length > 0 && afterInterval - timestamps[0]! >= windowMs)
        timestamps.shift()

      if (timestamps.length >= maxRequests) {
        const waitMs = Math.max(0, windowMs - (afterInterval - timestamps[0]!) + 50)
        if (deadlineMs !== undefined && afterInterval + waitMs >= deadlineMs)
          return false
        await sleep(waitMs, signal)
        const afterWait = Date.now()
        if (deadlineMs !== undefined && afterWait >= deadlineMs)
          return false
        while (timestamps.length > 0 && afterWait - timestamps[0]! >= windowMs)
          timestamps.shift()
      }

      const stamped = Date.now()
      lastRequestAt = stamped
      timestamps.push(stamped)
      return true
    },
  }
}

async function listD1Databases(
  apiBase: string,
  accountId: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  deadlineMs?: number,
  signal?: AbortSignal,
): Promise<D1InventoryResult> {
  const databases: CloudflareD1Database[] = []
  const seenUuids = new Set<string>()
  let truncated = false
  let expectedTotalCount: number | null = null

  for (let page = 1; page <= MAX_D1_LIST_PAGES; page++) {
    const fetched = await fetchWithDeadline(
      fetchFn,
      `${apiBase}/accounts/${encodeURIComponent(accountId)}/d1/database?per_page=${D1_LIST_PER_PAGE}&page=${page}`,
      { headers },
      deadlineMs,
      signal,
    )
    if (fetched.status === 'budget_exceeded') {
      truncated = true
      break
    }
    const res = fetched.response
    let rawPayload: unknown
    try {
      if (!res.ok) {
        void res.body?.cancel?.().catch(() => {})
        throw new Error(`Cloudflare D1 database inventory failed with HTTP ${res.status}.`)
      }
      try {
        rawPayload = await fetched.payloadPromise()
      }
      catch (error) {
        if (error instanceof Error && error.message === '__D1_BUDGET_EXCEEDED__') {
          truncated = true
          break
        }
        throw error
      }
    }
    finally {
      fetched.cleanup()
    }

    const payload = rawPayload as {
      success?: boolean
      result?: CloudflareD1Database[]
      result_info?: {
        page?: number
        per_page?: number
        count?: number
        total_count?: number
        total_pages?: number
      }
    }
    if (payload.success === false)
      throw new Error('Cloudflare D1 database inventory returned an API error.')

    const rows = payload.result ?? []
    for (const row of rows) {
      if (!seenUuids.has(row.uuid)) {
        seenUuids.add(row.uuid)
        databases.push(row)
      }
    }

    const info = payload.result_info
    const perPage = typeof info?.per_page === 'number' && info.per_page > 0 ? info.per_page : D1_LIST_PER_PAGE
    const totalCount = typeof info?.total_count === 'number' && info.total_count >= 0 ? info.total_count : null
    if (totalCount !== null)
      expectedTotalCount = totalCount
    const totalPages = typeof info?.total_pages === 'number' && info.total_pages > 0
      ? info.total_pages
      : totalCount !== null
        ? Math.max(1, Math.ceil(totalCount / perPage))
        : null

    if (rows.length === 0) {
      if (totalPages !== null && page < totalPages)
        truncated = true
      break
    }

    const reachedEnd = (totalCount !== null && databases.length >= totalCount)
      || (totalPages !== null && page >= totalPages)
      || (totalPages === null && totalCount === null && rows.length < perPage)

    if (reachedEnd)
      break

    if (page === MAX_D1_LIST_PAGES) {
      truncated = true
      break
    }
  }

  if (expectedTotalCount !== null && databases.length < expectedTotalCount)
    truncated = true

  return { databases, truncated }
}

async function resolveScopedDatabases(
  apiBase: string,
  accountId: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  env?: Readonly<Record<string, string>>,
  deadlineMs?: number,
  signal?: AbortSignal,
): Promise<D1InventoryResult> {
  const { databases: allDatabases, truncated } = await listD1Databases(apiBase, accountId, headers, fetchFn, deadlineMs, signal)
  const explicitIds = new Set(parseCsvList(env?.D1_DATABASE_IDS))
  const prefixes = parseCsvList(env?.D1_DATABASE_PREFIXES)
  const hasExplicitScope = explicitIds.size > 0 || prefixes.length > 0

  const scoped = allDatabases.filter((db) => {
    const isExplicitMatch = explicitIds.has(db.uuid) || explicitIds.has(db.name)
    if (isExplicitMatch)
      return true
    if (NON_PROD_DATABASE_NAME_PATTERN.test(db.name))
      return false
    if (!hasExplicitScope)
      return true
    return prefixes.some(prefix => db.name.startsWith(prefix))
  })

  return { databases: scoped, truncated }
}

type GraphqlExecuteResult
  = | { status: 'ok', account: CloudflareGraphqlAccountPayload }
    | { status: 'budget_exceeded' }

async function executeD1Graphql(
  apiBase: string,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  pacer: GraphqlPacer,
  query: string,
  variables: Record<string, unknown>,
  deadlineMs?: number,
  signal?: AbortSignal,
): Promise<GraphqlExecuteResult> {
  for (let attempt = 0; attempt <= MAX_GRAPHQL_RETRIES; attempt++) {
    const hasTurn = await pacer.waitTurn(deadlineMs, signal)
    if (!hasTurn)
      return { status: 'budget_exceeded' }

    const fetched = await fetchWithDeadline(
      fetchFn,
      `${apiBase}/graphql`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      },
      deadlineMs,
      signal,
    )
    if (fetched.status === 'budget_exceeded')
      return { status: 'budget_exceeded' }
    const res = fetched.response

    let rawPayload: unknown
    try {
      if (res.status === 429 || res.status === 500 || res.status === 502 || res.status === 503 || res.status === 504) {
        void res.body?.cancel?.().catch(() => {})
        if (attempt < MAX_GRAPHQL_RETRIES) {
          const delayMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null, attempt)
          if (deadlineMs !== undefined && Date.now() + delayMs >= deadlineMs)
            return { status: 'budget_exceeded' }
          await sleep(delayMs, signal)
          continue
        }
        throw new Error(`Cloudflare D1 GraphQL query failed with HTTP ${res.status} after ${MAX_GRAPHQL_RETRIES + 1} attempts.`)
      }

      if (!res.ok) {
        void res.body?.cancel?.().catch(() => {})
        throw new Error(`Cloudflare D1 GraphQL query failed with HTTP ${res.status}.`)
      }

      try {
        rawPayload = await fetched.payloadPromise()
      }
      catch (error) {
        if (error instanceof Error && error.message === '__D1_BUDGET_EXCEEDED__')
          return { status: 'budget_exceeded' }
        throw error
      }
    }
    finally {
      fetched.cleanup()
    }

    const payload = rawPayload as {
      errors?: Array<{ message?: string, extensions?: { code?: string } }>
      data?: {
        viewer?: {
          accounts?: CloudflareGraphqlAccountPayload[]
        }
      }
    }
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const firstMessage = payload.errors[0]?.message ?? 'unknown error'
      if (attempt < MAX_GRAPHQL_RETRIES && /rate\s*limit|too\s*many\s*requests|quota/i.test(firstMessage)) {
        const delayMs = parseRetryAfterMs(res.headers?.get?.('retry-after') ?? null, attempt)
        if (deadlineMs !== undefined && Date.now() + delayMs >= deadlineMs)
          return { status: 'budget_exceeded' }
        await sleep(delayMs, signal)
        continue
      }
      throw new Error(`Cloudflare D1 GraphQL error: ${firstMessage}.`)
    }
    return { status: 'ok', account: payload.data?.viewer?.accounts?.[0] ?? {} }
  }

  throw new Error('Cloudflare D1 GraphQL query exhausted retries.')
}

function mergeRankedGroups(
  map: Map<string, AggregatedQuery>,
  db: CloudflareD1Database,
  rankedSets: ReadonlyArray<readonly CloudflareD1Group[]>,
): void {
  // Deduplicate raw SQL rows returned across multiple orderings before summing normalized patterns.
  const seenRawQueries = new Set<string>()
  for (const groups of rankedSets) {
    for (const group of groups) {
      const rawQuery = group.dimensions?.query ?? ''
      const rowDbId = group.dimensions?.databaseId?.trim() || db.uuid
      if (rowDbId !== db.uuid || !rawQuery)
        continue
      const rawKey = `${rowDbId}\0${rawQuery}`
      if (seenRawQueries.has(rawKey))
        continue
      seenRawQueries.add(rawKey)

      const queryPattern = stripSqlLiterals(rawQuery)
      if (!queryPattern)
        continue
      const key = `${db.uuid}\0${queryPattern}`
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
          databaseId: db.uuid,
          databaseName: db.name,
          queryPattern,
          count,
          rowsRead,
          rowsWritten,
          durationMs,
        })
      }
    }
  }
}

async function collectSingleWindowDatabaseQueries(
  apiBase: string,
  accountId: string,
  db: CloudflareD1Database,
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  pacer: GraphqlPacer,
  window: { start: string, end: string },
  limit = 100,
  signal?: AbortSignal,
): Promise<Map<string, AggregatedQuery>> {
  const map = new Map<string, AggregatedQuery>()
  const result = await executeD1Graphql(apiBase, headers, fetchFn, pacer, D1_SINGLE_WINDOW_GRAPHQL, {
    accountTag: accountId,
    databaseId: db.uuid,
    dateStart: window.start,
    dateEnd: window.end,
    limit,
  }, undefined, signal)
  if (result.status !== 'ok')
    throw new Error('Cloudflare D1 GraphQL query exceeded time budget.')
  const account = result.account
  mergeRankedGroups(map, db, [
    account.byRowsRead ?? account.d1QueriesAdaptiveGroups ?? [],
    account.byRowsWritten ?? [],
    account.byDuration ?? [],
  ])
  return map
}

async function collectDualWindowFleetQueries(
  apiBase: string,
  accountId: string,
  databases: readonly CloudflareD1Database[],
  headers: Record<string, string>,
  fetchFn: typeof globalThis.fetch,
  pacer: GraphqlPacer,
  windows: { current: { start: string, end: string }, prior: { start: string, end: string } },
  deadlineMs: number,
  limit = 100,
): Promise<{
  currentMap: Map<string, AggregatedQuery>
  priorMap: Map<string, AggregatedQuery>
  scannedDatabases: CloudflareD1Database[]
  fleetTruncated: boolean
}> {
  const currentMap = new Map<string, AggregatedQuery>()
  const priorMap = new Map<string, AggregatedQuery>()
  const scannedDatabases: CloudflareD1Database[] = []
  let fleetTruncated = false

  // Query each database sequentially with combined aliases (1 GraphQL request per DB) and stop before the runner deadline.
  for (const db of databases) {
    const result = await executeD1Graphql(apiBase, headers, fetchFn, pacer, D1_DUAL_WINDOW_GRAPHQL, {
      accountTag: accountId,
      databaseId: db.uuid,
      currentStart: windows.current.start,
      currentEnd: windows.current.end,
      priorStart: windows.prior.start,
      priorEnd: windows.prior.end,
      limit,
    }, deadlineMs)
    if (result.status === 'budget_exceeded') {
      fleetTruncated = true
      break
    }
    const account = result.account
    mergeRankedGroups(currentMap, db, [
      account.currentByRowsRead ?? account.d1QueriesAdaptiveGroups ?? [],
      account.currentByRowsWritten ?? [],
      account.currentByDuration ?? [],
    ])
    mergeRankedGroups(priorMap, db, [
      account.priorByRowsRead ?? [],
      account.priorByRowsWritten ?? [],
      account.priorByDuration ?? [],
    ])
    scannedDatabases.push(db)
  }

  return { currentMap, priorMap, scannedDatabases, fleetTruncated }
}

export const tools = {
  'cf-d1-query-summary': {
    description: 'Fetch Cloudflare D1 GraphQL query aggregates for one scoped production database with SQL literals stripped.',
    args: {
      databaseId: { type: 'string', required: true, description: 'Cloudflare D1 database UUID within configured scope.' },
      days: { type: 'int', required: false, min: 1, max: 30, description: 'Trailing complete UTC days (1-30, default 7).' },
    },
    secrets: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'],
    async run(args: { databaseId: string, days?: number }, ctx: ToolRunContext) {
      const apiBase = cloudflareApiBase(ctx.env)
      const accountId = resolveAccountId(ctx.env, ctx.secrets)
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const headers = { Authorization: `Bearer ${ctx.secrets?.CLOUDFLARE_API_TOKEN ?? ''}` }
      const targetId = args.databaseId.trim()

      const { databases: scoped } = await resolveScopedDatabases(apiBase, accountId, headers, fetchFn, ctx.env, undefined, ctx.signal)
      const matched = scoped.find(db => db.uuid === targetId)
      if (!matched)
        throw new Error(`D1 database "${targetId}" is outside the configured review scope.`)

      const days = typeof args.days === 'number' && Number.isSafeInteger(args.days) && args.days >= 1 && args.days <= 30
        ? args.days
        : 7
      const now = new Date()
      const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
      const window = {
        start: formatUtcDate(new Date(todayUtcMs - days * 86_400_000)),
        end: formatUtcDate(new Date(todayUtcMs - 86_400_000)),
      }
      const pacer = createGraphqlPacer(ctx.env)
      const aggregated = await collectSingleWindowDatabaseQueries(apiBase, accountId, matched, headers, fetchFn, pacer, window, 100, ctx.signal)
      const allRows = [...aggregated.values()]
      // Reserve top slots across reads, writes, and duration so write/duration leaders are never truncated.
      const selected = new Map<string, AggregatedQuery>()
      const addLeaders = (sorted: AggregatedQuery[], quota: number): void => {
        for (const row of sorted.slice(0, quota))
          selected.set(row.queryPattern, row)
      }
      addLeaders([...allRows].sort((a, b) => b.rowsRead - a.rowsRead), 9)
      addLeaders([...allRows].sort((a, b) => b.rowsWritten - a.rowsWritten), 8)
      addLeaders([...allRows].sort((a, b) => b.durationMs - a.durationMs), 8)
      for (const row of [...allRows].sort((a, b) => (b.rowsRead - a.rowsRead) || (b.rowsWritten - a.rowsWritten) || (b.durationMs - a.durationMs))) {
        if (selected.size >= 25)
          break
        selected.set(row.queryPattern, row)
      }
      return { databaseId: matched.uuid, databaseName: matched.name, window, queries: [...selected.values()] }
    },
  },
} as const

export default async function d1QueryReview(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const timeBudgetMs = parsePositiveNumber(ctx.env?.D1_TIME_BUDGET_MS, DEFAULT_FLEET_TIME_BUDGET_MS)
  const deadlineMs = Date.now() + timeBudgetMs

  const apiBase = cloudflareApiBase(ctx.env)
  const accountId = resolveAccountId(ctx.env, ctx.secrets)
  const fetchFn = ctx.fetch ?? globalThis.fetch
  const headers = { Authorization: `Bearer ${ctx.secrets?.CLOUDFLARE_API_TOKEN ?? ''}` }

  const readRowsThreshold = parsePositiveNumber(ctx.env?.D1_READ_ROWS_THRESHOLD, DEFAULT_READ_ROWS_THRESHOLD)
  const writeRowsThreshold = parsePositiveNumber(ctx.env?.D1_WRITE_ROWS_THRESHOLD, DEFAULT_WRITE_ROWS_THRESHOLD)
  const durationMsThreshold = parsePositiveNumber(ctx.env?.D1_DURATION_MS_THRESHOLD, DEFAULT_DURATION_MS_THRESHOLD)
  const regressionRatio = parsePositiveNumber(ctx.env?.D1_REGRESSION_RATIO, DEFAULT_REGRESSION_RATIO)

  const { databases: scopedDatabases, truncated: inventoryTruncated } = await resolveScopedDatabases(apiBase, accountId, headers, fetchFn, ctx.env, deadlineMs)

  if (scopedDatabases.length === 0 && !inventoryTruncated) {
    return ctx.stateIssue
      ? { closeStateIssue: true, title: 'D1 query review: no scoped databases', body: 'No matching production D1 databases were found.' }
      : null
  }

  const todayUtcMs = resolveAnchorUtcMs(ctx.env?.D1_AS_OF_DATE)
  const todayAsOfDate = formatUtcDate(new Date(todayUtcMs))
  const sortedScoped = [...scopedDatabases].sort((a, b) => a.uuid.localeCompare(b.uuid))
  const currentFleetKey = buildD1FleetKey({
    databaseUuids: sortedScoped.map(db => db.uuid),
    thresholds: {
      readRows: readRowsThreshold,
      writeRows: writeRowsThreshold,
      durationMs: durationMsThreshold,
      regressionRatio,
    },
  })

  const sweepHistory = parseD1SweepHistory(ctx.stateIssue)
  const priorSweep = sweepHistory.activeSweep
  const nextSeq = sweepHistory.latestSeq + 1
  let activeAsOfDate = todayAsOfDate
  let batchStartIndex = 0
  let resumedFromCursor = false
  let priorBatchClean = true
  let activePriorCursor: string | null = null
  if (priorSweep) {
    const nextIdx = sortedScoped.findIndex(db => db.uuid.localeCompare(priorSweep.cursor) > 0)
    if (nextIdx >= 0) {
      // Always advance round-robin from the prior cursor so large fleets never starve tail databases across weekly or drifting runs.
      batchStartIndex = nextIdx
      resumedFromCursor = true
      activePriorCursor = priorSweep.cursor

      const priorAnchorUtcMs = resolveAnchorUtcMs(priorSweep.asOfDate)
      const ageMs = todayUtcMs - priorAnchorUtcMs
      const isCoherentFreshSweep = priorSweep.fleetKey === currentFleetKey
        && ageMs >= 0
        && ageMs <= MAX_SWEEP_AGE_DAYS * 86_400_000
      if (isCoherentFreshSweep) {
        activeAsOfDate = priorSweep.asOfDate
        priorBatchClean = priorSweep.clean
      }
      else {
        // Window expired or fleet membership changed mid-sweep: keep round-robin progress with fresh windows,
        // but disallow closing the tracking issue until a full coherent sweep completes.
        priorBatchClean = false
      }
    }
  }
  const windows = buildUtcDateWindows(activeAsOfDate)
  const batchDatabases = sortedScoped.slice(batchStartIndex)

  const pacer = createGraphqlPacer(ctx.env)

  const { currentMap, priorMap, scannedDatabases, fleetTruncated } = await collectDualWindowFleetQueries(
    apiBase,
    accountId,
    batchDatabases,
    headers,
    fetchFn,
    pacer,
    windows,
    deadlineMs,
  )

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

  const advancedCursor = scannedDatabases.length > 0
    ? sanitizeCursorToken(scannedDatabases[scannedDatabases.length - 1]!.uuid)
    : ''
  const safeCursor = advancedCursor || (activePriorCursor ? sanitizeCursorToken(activePriorCursor) : '')
  const completedCount = batchStartIndex + scannedDatabases.length
  const remainingCount = Math.max(0, batchDatabases.length - scannedDatabases.length)
  const currentSweepClean = (resumedFromCursor ? priorBatchClean : true) && flagged.length === 0
  const hasStateTracking = Boolean(ctx.stateKey?.trim() || ctx.stateIssue)
  const bodyMayBeTruncated = isStateIssueBodyPotentiallyTruncated(ctx.stateIssue?.body)
  const clearMarker = formatD1SweepClearMarker(nextSeq)

  if (flagged.length === 0 && !inventoryTruncated && !fleetTruncated) {
    if (!ctx.stateIssue)
      return null
    if (currentSweepClean) {
      return {
        closeStateIssue: true,
        title: 'D1 query review: query costs healthy',
        body: `All ${sortedScoped.length} scoped D1 databases are within cost and 7-day regression thresholds.`,
      }
    }
    if (!bodyMayBeTruncated) {
      const stripped = stripD1SweepMarkers(ctx.stateIssue.body)
      const nextBody = sweepHistory.hasCommentMarkers
        ? (stripped ? `${clearMarker}\n\n${stripped}` : clearMarker)
        : (stripped || `Completed remaining D1 fleet batch (${sortedScoped.length} scoped databases); earlier findings remain open.`)
      if (nextBody.length <= MAX_STATE_ISSUE_BODY_CHARS) {
        return {
          upsertStateIssue: true,
          reason: 'Completed remaining D1 fleet batch with no new findings; cleared sweep cursor while preserving earlier findings.',
          title: ctx.stateIssue.title || 'D1 query review',
          body: nextBody,
        }
      }
    }
    return {
      prompt: `Completed the remaining D1 fleet batch (${completedCount}/${sortedScoped.length} scoped databases) with no new findings. Because tracking issue #${ctx.stateIssue.number} has a long body that was truncated in the snapshot, do NOT overwrite the issue body with upsert_issue; post a comment containing \`${clearMarker}\` so the next run starts a fresh sweep while keeping existing findings intact.`,
      context: {
        windows,
        sweepAsOfDate: activeAsOfDate,
        fleetKey: currentFleetKey,
        inventoryTruncated: false,
        fleetTruncated: false,
        scannedDatabaseCount: scannedDatabases.length,
        totalScopedDatabaseCount: sortedScoped.length,
        remainingDatabaseCount: 0,
        resumeCursor: null,
        resumeSweepMarker: null,
        clearSweepMarker: clearMarker,
        databases: scannedDatabases.map(db => ({ uuid: db.uuid, name: db.name })),
        flaggedQueries: [],
      },
      allowedTools: ['cf-d1-query-summary'],
      allowedOutputs: ['comment'],
      priority: 5,
    }
  }

  if (flagged.length === 0 && fleetTruncated && !inventoryTruncated && advancedCursor && hasStateTracking) {
    const marker = formatD1SweepMarker(nextSeq, activeAsOfDate, currentFleetKey, currentSweepClean, advancedCursor)
    if (!ctx.stateIssue) {
      return {
        upsertStateIssue: true,
        reason: `Scanned ${completedCount}/${sortedScoped.length} scoped D1 databases within runner budget; saved resume cursor for next batch.`,
        title: `D1 query review: batch in progress (${completedCount}/${sortedScoped.length} databases)`,
        body: [
          marker,
          '',
          `Scanned ${scannedDatabases.length} scoped D1 databases (${completedCount}/${sortedScoped.length} total) within the runner time and rate-limit budget with no flagged queries so far.`,
          `${remainingCount} databases remain and will resume automatically on the next run.`,
        ].join('\n'),
      }
    }
    if (!bodyMayBeTruncated) {
      const stripped = stripD1SweepMarkers(ctx.stateIssue.body)
      const fallbackNote = `Scanned ${completedCount}/${sortedScoped.length} scoped D1 databases within runner budget (${remainingCount} remaining).`
      const nextBody = stripped ? `${marker}\n\n${stripped}` : `${marker}\n\n${fallbackNote}`
      if (nextBody.length <= MAX_STATE_ISSUE_BODY_CHARS) {
        return {
          upsertStateIssue: true,
          reason: `Scanned ${completedCount}/${sortedScoped.length} scoped D1 databases within runner budget; advanced resume cursor.`,
          title: ctx.stateIssue.title || `D1 query review: batch in progress (${completedCount}/${sortedScoped.length} databases)`,
          body: nextBody,
        }
      }
    }
    return {
      prompt: `Scanned ${completedCount}/${sortedScoped.length} scoped D1 databases within runner budget with no new findings (${remainingCount} remaining). Because tracking issue #${ctx.stateIssue.number} has a long body that was truncated in the snapshot, do NOT overwrite the issue body with upsert_issue; post a comment containing \`${marker}\` so the next run resumes without losing existing findings.`,
      context: {
        windows,
        sweepAsOfDate: activeAsOfDate,
        fleetKey: currentFleetKey,
        inventoryTruncated: false,
        fleetTruncated: true,
        scannedDatabaseCount: scannedDatabases.length,
        totalScopedDatabaseCount: sortedScoped.length,
        remainingDatabaseCount: remainingCount,
        resumeCursor: advancedCursor,
        resumeSweepMarker: marker,
        clearSweepMarker: null,
        databases: scannedDatabases.map(db => ({ uuid: db.uuid, name: db.name })),
        flaggedQueries: [],
      },
      allowedTools: ['cf-d1-query-summary'],
      allowedOutputs: ['comment'],
      priority: 5,
    }
  }

  let prompt: string
  const resumeMarker = !inventoryTruncated && fleetTruncated && hasStateTracking && safeCursor
    ? formatD1SweepMarker(nextSeq, activeAsOfDate, currentFleetKey, false, safeCursor)
    : null
  const needsFinalBatchCursorClear = !fleetTruncated && !inventoryTruncated && resumedFromCursor && flagged.length > 0 && hasStateTracking
  if (flagged.length === 0 && inventoryTruncated) {
    prompt = 'Cloudflare D1 database inventory reached the pagination limit, hit the runner deadline, or returned fewer databases than total_count; inspect remaining coverage and update the tracking issue without closing it.'
  }
  else if (flagged.length === 0 && fleetTruncated && !hasStateTracking) {
    prompt = `Cloudflare D1 fleet scan stopped after ${completedCount}/${sortedScoped.length} scoped databases due to the runner time or GraphQL rate-limit budget, and issue state tracking is disabled so progress cannot be checkpointed; report incomplete coverage (${remainingCount} databases unscanned).`
  }
  else if (flagged.length === 0 && fleetTruncated) {
    prompt = 'Cloudflare D1 fleet scan hit the runner time or GraphQL rate-limit budget before completing a database query; inspect quota settings and update the tracking issue without closing it.'
  }
  else {
    const promptParts = [
      'Review the high-cost and regressed Cloudflare D1 queries in `.pulld-context.json` (SQL literals and comments have been stripped; keep production read-only).',
      'Use `pulld tool cf-d1-query-summary --database-id <uuid>` to drill into a scoped database if needed.',
      'Trace expensive queries to source code, schema, and indexes, verify improved plans locally with fixtures, propose a minimal verified fix PR when practical, and update the tracking issue.',
    ]
    if (inventoryTruncated)
      promptParts.push('Cloudflare D1 database inventory was incomplete (pagination limit, deadline, or short count); keep the tracking issue open and do not record a sweep checkpoint cursor.')
    else if (resumeMarker)
      promptParts.push(`This run scanned ${completedCount}/${sortedScoped.length} scoped databases before hitting the runner budget; place \`${resumeMarker}\` at the top of the tracking issue (or in a comment if preserving a long issue body) so the next run resumes the remaining ${remainingCount} databases.`)
    else if (needsFinalBatchCursorClear)
      promptParts.push(`This final batch completed the sweep (${completedCount}/${sortedScoped.length} scoped databases); remove any \`pulld:d1-sweep\` marker or include \`${clearMarker}\` in your tracking issue update or comment so the next run starts a fresh sweep from the first database.`)
    else if (fleetTruncated)
      promptParts.push(`This run scanned ${completedCount}/${sortedScoped.length} scoped databases before hitting the runner budget (${remainingCount} databases unscanned).`)
    prompt = promptParts.join(' ')
  }

  return {
    prompt,
    context: {
      windows,
      sweepAsOfDate: activeAsOfDate,
      fleetKey: currentFleetKey,
      inventoryTruncated,
      fleetTruncated,
      scannedDatabaseCount: scannedDatabases.length,
      totalScopedDatabaseCount: sortedScoped.length,
      remainingDatabaseCount: remainingCount,
      resumeCursor: resumeMarker ? safeCursor : null,
      resumeSweepMarker: resumeMarker,
      clearSweepMarker: needsFinalBatchCursorClear ? clearMarker : null,
      databases: scannedDatabases.map(db => ({ uuid: db.uuid, name: db.name })),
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
