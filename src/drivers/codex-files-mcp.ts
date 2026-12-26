import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, relative, resolve, sep } from 'node:path'
import { isPlainObject } from '../types.ts'

export const CODEX_FILES_TOKEN_ENV = 'PULLD_CODEX_FILES_TOKEN'
export const CODEX_FILES_UNIFORM_ERROR = 'This path cannot be opened.'
export const CODEX_FILES_BINARY_ERROR = 'Binary files cannot be read.'

const MAX_REQUEST_BODY_BYTES = 64 * 1024
const MAX_READ_FILE_BYTES = 1024 * 1024
const MAX_READ_OUTPUT_BYTES = 256 * 1024
const MAX_READ_LIMIT_LINES = 2000
const MAX_LIST_FILES = 500
const MAX_SEARCH_FILE_BYTES = 1024 * 1024
const MAX_SEARCH_SCAN_BYTES = 16 * 1024 * 1024
const MAX_SEARCH_MATCHES = 200
const MAX_SEARCH_OUTPUT_BYTES = 128 * 1024
const MAX_SEARCH_LINE_CHARS = 500
const MAX_WALK_DEPTH = 32
const BINARY_SNIFF_BYTES = 8192

export interface CodexFilesMcpServer {
  url: string
  port: number
  token: string
  close: () => Promise<void>
}

class BinaryFileError extends Error {
  constructor() {
    super(CODEX_FILES_BINARY_ERROR)
  }
}

class PathAccessError extends Error {
  constructor() {
    super(CODEX_FILES_UNIFORM_ERROR)
  }
}

function constantTimeAuthEquals(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided).digest()
  const right = createHash('sha256').update(expected).digest()
  return timingSafeEqual(left, right)
}

function hasGitSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).includes('.git')
}

function resolveCanonicalRoot(workspaceDir: string): string {
  try {
    return realpathSync(workspaceDir)
  }
  catch {
    throw new PathAccessError()
  }
}

function resolveInsideRoot(rootDir: string, requestedPath: string): { root: string, target: string } {
  if (typeof requestedPath !== 'string' || requestedPath.length === 0 || requestedPath.includes('\0'))
    throw new PathAccessError()
  if (hasGitSegment(requestedPath))
    throw new PathAccessError()
  const root = resolveCanonicalRoot(rootDir)
  const candidate = resolve(root, requestedPath)
  let real: string
  try {
    real = realpathSync(candidate)
  }
  catch {
    throw new PathAccessError()
  }
  if (real !== root && !real.startsWith(root + sep))
    throw new PathAccessError()
  const rel = relative(root, real)
  if (rel.length > 0 && hasGitSegment(rel))
    throw new PathAccessError()
  return { root, target: real }
}

function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.length, BINARY_SNIFF_BYTES)
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0)
      return true
  }
  return false
}

function readCappedFile(filePath: string, maxBytes: number): { buffer: Buffer, truncated: boolean } {
  let fd: number
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  }
  catch {
    throw new PathAccessError()
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile())
      throw new PathAccessError()
    const targetBytes = Math.min(st.size, maxBytes + 1)
    const buffer = Buffer.allocUnsafe(targetBytes)
    let offset = 0
    while (offset < targetBytes) {
      const n = readSync(fd, buffer, offset, targetBytes - offset, offset)
      if (n <= 0)
        break
      offset += n
    }
    const truncated = offset > maxBytes || st.size > maxBytes
    const sliced = buffer.subarray(0, Math.min(offset, maxBytes))
    return { buffer: sliced, truncated }
  }
  finally {
    closeSync(fd)
  }
}

function truncateUtf8(text: string, maxBytes: number): { text: string, truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes)
    return { text, truncated: false }
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes)
      low = mid
    else
      high = mid - 1
  }
  return { text: text.slice(0, low), truncated: true }
}

function* walkRegularFiles(folder: string, depth = 0): Generator<string> {
  if (depth > MAX_WALK_DEPTH)
    return
  let entries
  try {
    entries = readdirSync(folder, { withFileTypes: true })
  }
  catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name === '.git')
      continue
    const entryPath = join(folder, entry.name)
    // Dirent.isDirectory() and Dirent.isFile() are both false for symlinks, so symlinks are never traversed.
    if (entry.isDirectory())
      yield* walkRegularFiles(entryPath, depth + 1)
    else if (entry.isFile())
      yield entryPath
  }
}

function toPosixRelative(root: string, filePath: string): string {
  return relative(root, filePath).replaceAll('\\', '/')
}

function runReadFile(rootDir: string, args: Record<string, unknown>): string {
  const pathArg = args.path
  if (typeof pathArg !== 'string' || pathArg.trim().length === 0)
    throw new PathAccessError()
  const rawOffset = args.offset
  const offset = typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset) && rawOffset >= 1
    ? rawOffset
    : 1
  const rawLimit = args.limit
  const limit = typeof rawLimit === 'number' && Number.isSafeInteger(rawLimit) && rawLimit >= 1
    ? Math.min(rawLimit, MAX_READ_LIMIT_LINES)
    : MAX_READ_LIMIT_LINES

  const { target } = resolveInsideRoot(rootDir, pathArg)
  const { buffer, truncated: fileTruncated } = readCappedFile(target, MAX_READ_FILE_BYTES)
  if (isBinaryBuffer(buffer))
    throw new BinaryFileError()

  const lines = buffer.toString('utf8').split('\n')
  const slice = lines.slice(offset - 1, offset - 1 + limit)
  const formatted = slice.map((line, index) => `${offset + index}\t${line}`).join('\n')
  const { text, truncated: outputTruncated } = truncateUtf8(formatted, MAX_READ_OUTPUT_BYTES)
  return fileTruncated || outputTruncated ? `${text}\n...[truncated]` : text
}

function runListFiles(rootDir: string, args: Record<string, unknown>): string {
  const pathArg = args.path === undefined ? '.' : args.path
  if (typeof pathArg !== 'string' || pathArg.trim().length === 0)
    throw new PathAccessError()
  const { root, target } = resolveInsideRoot(rootDir, pathArg)
  let st
  try {
    st = statSync(target)
  }
  catch {
    throw new PathAccessError()
  }
  if (!st.isDirectory())
    throw new PathAccessError()

  const out: string[] = []
  for (const file of walkRegularFiles(target)) {
    if (out.length >= MAX_LIST_FILES)
      break
    out.push(toPosixRelative(root, file))
  }
  return out.join('\n')
}

function runSearch(rootDir: string, args: Record<string, unknown>): string {
  const textArg = args.text
  if (typeof textArg !== 'string' || textArg.length === 0)
    throw new PathAccessError()
  const pathArg = args.path === undefined ? '.' : args.path
  if (typeof pathArg !== 'string' || pathArg.trim().length === 0)
    throw new PathAccessError()

  const { root, target } = resolveInsideRoot(rootDir, pathArg)
  let st
  try {
    st = statSync(target)
  }
  catch {
    throw new PathAccessError()
  }

  const files = st.isFile()
    ? [target]
    : st.isDirectory()
      ? walkRegularFiles(target)
      : (() => {
          throw new PathAccessError()
        })()

  const matches: string[] = []
  let scannedBytes = 0
  let outputBytes = 0

  for (const file of files) {
    if (matches.length >= MAX_SEARCH_MATCHES || scannedBytes >= MAX_SEARCH_SCAN_BYTES || outputBytes >= MAX_SEARCH_OUTPUT_BYTES)
      break
    let readResult: { buffer: Buffer, truncated: boolean }
    try {
      const fileStat = statSync(file)
      if (!fileStat.isFile() || fileStat.size > MAX_SEARCH_FILE_BYTES)
        continue
      readResult = readCappedFile(file, MAX_SEARCH_FILE_BYTES)
    }
    catch {
      continue
    }
    scannedBytes += readResult.buffer.length
    if (isBinaryBuffer(readResult.buffer))
      continue
    const rel = toPosixRelative(root, file)
    const lines = readResult.buffer.toString('utf8').split('\n')
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (!line.includes(textArg))
        continue
      const entry = `${rel}:${i + 1}: ${line.length > MAX_SEARCH_LINE_CHARS ? `${line.slice(0, MAX_SEARCH_LINE_CHARS)}...` : line}`
      const entryBytes = Buffer.byteLength(entry, 'utf8') + 1
      if (outputBytes + entryBytes > MAX_SEARCH_OUTPUT_BYTES) {
        outputBytes = MAX_SEARCH_OUTPUT_BYTES
        break
      }
      matches.push(entry)
      outputBytes += entryBytes
      if (matches.length >= MAX_SEARCH_MATCHES)
        break
    }
  }

  return matches.length > 0 ? matches.join('\n') : 'No match.'
}

const TOOL_DEFINITIONS = [
  {
    name: 'read_file',
    description: 'Read a text file in the project workspace. Each line starts with its 1-based line number.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'list_files',
    description: 'List regular files in the project workspace below a folder.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'search',
    description: 'Find plain text in regular files of the project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
] as const

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function handleJsonRpc(rootDir: string, message: Record<string, unknown>, res: ServerResponse): void {
  const id = message.id
  const method = typeof message.method === 'string' ? message.method : ''
  const params = isPlainObject(message.params) ? message.params : {}

  // JSON-RPC notification (no id): acknowledge with HTTP 202 and empty body.
  if (id === undefined) {
    res.writeHead(202).end()
    return
  }

  if (method === 'initialize') {
    const protocolVersion = typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
      ? params.protocolVersion
      : '2025-03-26'
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'pulld-files', version: '1.0.0' },
      },
    })
    return
  }

  if (method === 'ping') {
    writeJson(res, 200, { jsonrpc: '2.0', id, result: {} })
    return
  }

  if (method === 'tools/list') {
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: { tools: TOOL_DEFINITIONS },
    })
    return
  }

  if (method !== 'tools/call') {
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found.' },
    })
    return
  }

  const toolName = typeof params.name === 'string' ? params.name : ''
  const toolArgs = isPlainObject(params.arguments) ? params.arguments : {}

  try {
    let text: string
    if (toolName === 'read_file') {
      text = runReadFile(rootDir, toolArgs)
    }
    else if (toolName === 'list_files') {
      text = runListFiles(rootDir, toolArgs)
    }
    else if (toolName === 'search') {
      text = runSearch(rootDir, toolArgs)
    }
    else {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: 'Unknown tool.' }],
          isError: true,
        },
      })
      return
    }
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        isError: false,
      },
    })
  }
  catch (error: unknown) {
    const text = error instanceof BinaryFileError
      ? CODEX_FILES_BINARY_ERROR
      : CODEX_FILES_UNIFORM_ERROR
    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text }],
        isError: true,
      },
    })
  }
}

function readLimitedJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  onDone: (result: { ok: true, value: Record<string, unknown> } | { ok: false, status: number }) => void,
): void {
  const chunks: Buffer[] = []
  let totalBytes = 0
  let settled = false
  const finish = (result: { ok: true, value: Record<string, unknown> } | { ok: false, status: number }): void => {
    if (settled)
      return
    settled = true
    onDone(result)
  }

  req.on('data', (chunk: Buffer) => {
    if (settled)
      return
    totalBytes += chunk.byteLength
    if (totalBytes > maxBytes) {
      finish({ ok: false, status: 413 })
      return
    }
    chunks.push(chunk)
  })
  req.on('error', () => finish({ ok: false, status: 400 }))
  req.on('end', () => {
    if (settled)
      return
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8'))
    }
    catch {
      finish({ ok: false, status: 400 })
      return
    }
    if (!isPlainObject(parsed)) {
      finish({ ok: false, status: 400 })
      return
    }
    finish({ ok: true, value: parsed })
  })
}

/**
 * Starts an ephemeral loopback-only HTTP MCP server exposing strictly read-only workspace tools
 * (`read_file`, `list_files`, `search`) for no-shell Codex reviews.
 */
export async function startCodexFilesMcpServer(workspaceDir: string): Promise<CodexFilesMcpServer> {
  // Pin canonical workspace root when present; missing workspaces still fail closed inside resolveInsideRoot.
  let pinnedRoot: string
  try {
    pinnedRoot = realpathSync(workspaceDir)
  }
  catch {
    pinnedRoot = resolve(workspaceDir)
  }
  const token = randomBytes(32).toString('hex')
  const expectedAuth = `Bearer ${token}`

  const server: Server = createServer((req, res) => {
    if (req.headers.origin !== undefined) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end()
      return
    }
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    }
    catch {
      res.writeHead(400).end()
      return
    }
    if (pathname !== '/mcp') {
      res.writeHead(404).end()
      return
    }
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    if (!constantTimeAuthEquals(authHeader, expectedAuth)) {
      res.writeHead(401).end()
      return
    }
    const declaredLength = Number(req.headers['content-length'])
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BODY_BYTES) {
      res.writeHead(413, { connection: 'close' }).end()
      req.destroy()
      return
    }

    readLimitedJsonBody(req, MAX_REQUEST_BODY_BYTES, (result) => {
      if (!result.ok) {
        if (result.status === 413) {
          res.writeHead(413, { connection: 'close' }).end()
          req.destroy()
          return
        }
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error.' },
        })
        return
      }
      handleJsonRpc(pinnedRoot, result.value, res)
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  server.unref()

  const addr = server.address() as AddressInfo | null
  if (!addr) {
    server.close()
    throw new Error('Codex files MCP server failed to bind a loopback port.')
  }

  let closed = false
  const close = (): Promise<void> => {
    if (closed)
      return Promise.resolve()
    closed = true
    return new Promise<void>((resolveClose) => {
      server.closeAllConnections?.()
      server.close(() => resolveClose())
    })
  }

  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    port: addr.port,
    token,
    close,
  }
}
