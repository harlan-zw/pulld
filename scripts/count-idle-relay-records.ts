/**
 * Counts the old records in every part of a relay. It only reads, and it prints numbers, never names.
 *
 *   CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/count-idle-relay-records.ts <namespace-id>
 *
 * The namespace id comes from `cf durable-objects namespaces list`, class `BridgeRelay`.
 * There is no option to delete anything, and every query starts with SELECT.
 */
import process from 'node:process'
import { pathToFileURL } from 'node:url'

const DAY_MS = 24 * 60 * 60 * 1000
const API = 'https://api.cloudflare.com/client/v4'

type Row = Record<string, unknown>
/** Asks one part of the relay. Tests give a local database here. */
export type ReadPart = (partId: string, sql: string) => Promise<Row[]>

export interface RecordCount {
  old: number
  kept: number
}

const TABLES = `SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('daemon_owners', 'do_identity', 'license_deliveries', 'license_delivery_attempts', 'tenant_rate_limits', 'jobs')`

/** One SELECT that counts the old records and all records of each kind. */
function countQuery(tables: ReadonlyMap<string, string>, now: number): string {
  const idle = now - 30 * DAY_MS
  const order = now - 90 * DAY_MS
  const signs = ['daemon_owners', 'jobs'].filter(table => tables.has(table)).map(table => `SELECT updated_at FROM ${table}`)
  const old: Record<string, string> = {
    daemon_owners: `updated_at <= ${idle}`,
    // An old relay kept no time for an account. The relay then takes the last sign of its computers and jobs, and so does this.
    // Without a sign, the time starts at the next visit, so the account is not old yet.
    do_identity: tables.get('do_identity')?.includes('updated_at') ? `updated_at <= ${idle}` : signs.length > 0 ? `COALESCE((SELECT MAX(updated_at) FROM (${signs.join(' UNION ALL ')})), ${now}) <= ${idle}` : '0',
    license_deliveries: `delivered_at <= ${order}`,
    license_delivery_attempts: `started_at * 1000 <= ${order}`,
    // A request counter has the account number in its name.
    tenant_rate_limits: `reset_at <= ${now}`,
  }
  const columns = Object.entries(old).filter(([table]) => tables.has(table)).flatMap(([table, condition]) => [
    `(SELECT COUNT(*) FROM ${table} WHERE ${condition}) AS ${table}_old`,
    `(SELECT COUNT(*) FROM ${table}) AS ${table}_all`,
  ])
  return `SELECT ${columns.join(', ') || '0 AS empty_part'}`
}

const KINDS = {
  'Names of computers': ['daemon_owners'],
  'Account numbers': ['do_identity', 'tenant_rate_limits'],
  'Order numbers': ['license_deliveries', 'license_delivery_attempts'],
}

export async function countIdleRecords(partIds: readonly string[], read: ReadPart, now = Date.now()): Promise<Record<string, RecordCount>> {
  const counts: Record<string, RecordCount> = Object.fromEntries(Object.keys(KINDS).map(kind => [kind, { old: 0, kept: 0 }]))
  for (const id of partIds) {
    const tables = new Map((await read(id, TABLES)).map(row => [String(row.name), String(row.sql)]))
    const [row] = await read(id, countQuery(tables, now))
    for (const [kind, names] of Object.entries(KINDS)) {
      for (const name of names.filter(name => tables.has(name))) {
        const old = Number(row?.[`${name}_old`])
        const all = Number(row?.[`${name}_all`])
        if (!Number.isInteger(old) || !Number.isInteger(all))
          throw new Error(`Part ${id.slice(0, 8)} gave an answer that this script cannot read.`)
        counts[kind]!.old += old
        counts[kind]!.kept += all - old
      }
    }
  }
  return counts
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Cloudflare sends the rows as lists beside the column names. */
function readRows(result: unknown): Row[] {
  const answer = Array.isArray(result) ? result[0] : result
  const table = isRecord(answer) && isRecord(answer.results) ? answer.results : answer
  if (!isRecord(table) || !Array.isArray(table.columns) || !Array.isArray(table.rows))
    throw new Error('Cloudflare gave an answer that this script cannot read.')
  const { columns, rows } = table
  return rows.map(row => Object.fromEntries(columns.map((column, index) => [String(column), (row as unknown[])[index]])))
}

async function main(namespace: string | undefined): Promise<void> {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env
  if (!namespace || !account || !token)
    throw new Error('Usage: CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... node scripts/count-idle-relay-records.ts <namespace-id>')
  const call = async (path: string, body?: unknown): Promise<{ result: unknown, cursor?: string }> => {
    const response = await fetch(`${API}/accounts/${account}/workers/durable_objects/namespaces/${namespace}/${path}`, {
      headers: { 'authorization': `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
    })
    const answer: unknown = await response.json()
    if (!isRecord(answer) || answer.success !== true)
      throw new Error(`Cloudflare refused the request (${response.status}): ${JSON.stringify(isRecord(answer) ? answer.errors : answer).slice(0, 300)}`)
    const cursor = isRecord(answer.result_info) ? answer.result_info.cursor : undefined
    return { result: answer.result, ...(typeof cursor === 'string' && cursor ? { cursor } : {}) }
  }

  const parts: string[] = []
  let cursor: string | undefined
  do {
    const page = await call(`objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
    for (const part of Array.isArray(page.result) ? page.result : []) {
      if (isRecord(part) && typeof part.id === 'string' && part.hasStoredData !== false)
        parts.push(part.id)
    }
    cursor = page.cursor
  } while (cursor)

  const counts = await countIdleRecords(parts, async (id, sql) =>
    readRows((await call('query/v2', { durable_object_id: id, queries: [{ sql }] })).result))
  process.stdout.write(`Parts of the relay with data: ${parts.length}\n`)
  for (const [kind, { old, kept }] of Object.entries(counts))
    process.stdout.write(`${kind}: ${old} old, ${kept} still in use\n`)
  process.stdout.write('Nothing was changed.\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
