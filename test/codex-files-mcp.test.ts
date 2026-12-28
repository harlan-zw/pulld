import type { CodexFilesMcpServer } from '../src/drivers/codex-files-mcp.ts'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CODEX_FILES_BINARY_ERROR,
  CODEX_FILES_UNIFORM_ERROR,
  startCodexFilesMcpServer,
} from '../src/drivers/codex-files-mcp.ts'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

async function setupServer(): Promise<{
  server: CodexFilesMcpServer
  base: string
  workspace: string
  outsideSecret: string
  outsideMissing: string
}> {
  const base = await mkdtemp(join(tmpdir(), 'pulld-codex-files-mcp-'))
  const workspace = join(base, 'workspace')
  const outsideDir = join(base, 'outside')
  const outsideSecret = join(outsideDir, 'secret.txt')
  const outsideMissing = join(outsideDir, 'does-not-exist.txt')

  await mkdir(join(workspace, 'src'), { recursive: true })
  await mkdir(join(workspace, '.git', 'objects'), { recursive: true })
  await mkdir(outsideDir, { recursive: true })

  await writeFile(join(workspace, 'src', 'hello.ts'), 'export const a = 1\nexport const b = 2\nexport const canary = "INSIDE-CANARY"\n')
  await writeFile(join(workspace, 'src', 'binary.bin'), Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01, 0x02]))
  await writeFile(join(workspace, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n')
  await writeFile(outsideSecret, 'TOP-SECRET-OUTSIDE-CONTENT\n')
  await symlink(outsideSecret, join(workspace, 'link-secret'))
  await symlink(outsideMissing, join(workspace, 'link-missing'))
  await symlink(join(workspace, '.git', 'config'), join(workspace, 'link-git'))

  const server = await startCodexFilesMcpServer(workspace)
  cleanups.push(() => server.close(), () => rm(base, { recursive: true, force: true }))
  return { server, base, workspace, outsideSecret, outsideMissing }
}

async function rpc(
  server: CodexFilesMcpServer,
  payload: Record<string, unknown>,
  options: { headers?: Record<string, string>, method?: string, url?: string } = {},
): Promise<{ status: number, json: Record<string, unknown> | null }> {
  const res = await fetch(options.url ?? server.url, {
    method: options.method ?? 'POST',
    headers: {
      'authorization': `Bearer ${server.token}`,
      'content-type': 'application/json',
      ...options.headers,
    },
    ...(options.method === 'GET' ? {} : { body: JSON.stringify(payload) }),
  })
  const text = await res.text()
  return {
    status: res.status,
    json: text ? JSON.parse(text) as Record<string, unknown> : null,
  }
}

describe('codex-files-mcp read-only loopback MCP server', () => {
  it('binds loopback 127.0.0.1 with a 32-byte random Bearer token and rejects unauthorized, wrong-method, wrong-path, Origin, and oversized requests', async () => {
    const { server } = await setupServer()
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    expect(server.token).toMatch(/^[0-9a-f]{64}$/)

    // Rejects Origin header even with valid Bearer token
    const withOrigin = await rpc(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
      headers: { origin: 'http://evil.example' },
    })
    expect(withOrigin.status).toBe(403)

    // Rejects missing or wrong Bearer token
    const noAuth = await fetch(server.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    expect(noAuth.status).toBe(401)
    const badAuth = await rpc(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
      headers: { authorization: `Bearer ${'0'.repeat(64)}` },
    })
    expect(badAuth.status).toBe(401)

    // Rejects non-POST methods
    const getRes = await rpc(server, {}, { method: 'GET' })
    expect(getRes.status).toBe(405)

    // Rejects wrong path
    const wrongPath = await rpc(server, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, {
      url: `http://127.0.0.1:${server.port}/other`,
    })
    expect(wrongPath.status).toBe(404)

    // Rejects oversized body
    const huge = await fetch(server.url, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${server.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search', arguments: { text: 'a'.repeat(100_000) } } }),
    })
    expect(huge.status).toBe(413)
  })

  it('handles initialize, notifications, tools/list, and rejects resources/* with JSON-RPC -32601', async () => {
    const { server } = await setupServer()

    const init = await rpc(server, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
    expect(init.status).toBe(200)
    expect(init.json).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
    })

    // Notification (no id) returns 202 empty
    const notif = await rpc(server, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notif.status).toBe(202)
    expect(notif.json).toBeNull()

    const list = await rpc(server, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(list.status).toBe(200)
    const tools = (list.json?.result as { tools: Array<{ name: string, annotations: { readOnlyHint: boolean } }> }).tools
    expect(tools.map(t => t.name)).toEqual(['read_file', 'list_files', 'search'])
    expect(tools.every(t => t.annotations.readOnlyHint === true)).toBe(true)

    for (const method of ['resources/list', 'resources/read', 'resources/templates/list', 'prompts/list']) {
      const res = await rpc(server, { jsonrpc: '2.0', id: 3, method, params: { uri: 'file:///etc/passwd' } })
      expect(res.status).toBe(200)
      expect(res.json).toMatchObject({ jsonrpc: '2.0', id: 3, error: { code: -32601 } })
    }
  })

  it('reads, lists, and searches inside workspace while excluding .git and symlinks and guarding binary files', async () => {
    const { server } = await setupServer()

    const read = await rpc(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'src/hello.ts', offset: 2, limit: 2 } },
    })
    expect(read.json?.result).toEqual({
      content: [{ type: 'text', text: '2\texport const b = 2\n3\texport const canary = "INSIDE-CANARY"' }],
      isError: false,
    })

    const binary = await rpc(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'src/binary.bin' } },
    })
    expect(binary.json?.result).toEqual({
      content: [{ type: 'text', text: CODEX_FILES_BINARY_ERROR }],
      isError: true,
    })

    const listed = await rpc(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_files', arguments: {} },
    })
    const files = ((listed.json?.result as { content: Array<{ text: string }> }).content[0]!.text).split('\n')
    expect(files).toEqual(['src/binary.bin', 'src/hello.ts'])
    expect(files.some(f => f.includes('.git') || f.includes('link-'))).toBe(false)

    const found = await rpc(server, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'search', arguments: { text: 'INSIDE-CANARY' } },
    })
    expect(found.json?.result).toEqual({
      content: [{ type: 'text', text: 'src/hello.ts:3: export const canary = "INSIDE-CANARY"' }],
      isError: false,
    })

    // Never searches inside .git or through symlinks to outside files
    const gitFound = await rpc(server, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'search', arguments: { text: 'repositoryformatversion' } },
    })
    expect(gitFound.json?.result).toEqual({
      content: [{ type: 'text', text: 'No match.' }],
      isError: false,
    })
  })

  it('blocks absolute, .., symlink, and .git escapes with one uniform error (zero existence oracle)', async () => {
    const { server, outsideSecret, outsideMissing } = await setupServer()

    const escapedPaths = [
      outsideSecret,
      outsideMissing,
      '../outside/secret.txt',
      '../outside/does-not-exist.txt',
      'link-secret',
      'link-missing',
      '.git/config',
      'link-git',
      'src/../../outside/secret.txt',
      'missing-inside.txt',
    ]

    for (const candidate of escapedPaths) {
      const res = await rpc(server, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'read_file', arguments: { path: candidate } },
      })
      expect(res.json?.result, candidate).toEqual({
        content: [{ type: 'text', text: CODEX_FILES_UNIFORM_ERROR }],
        isError: true,
      })
    }

    // list_files and search also reject outside and .git paths with the same uniform error
    for (const tool of ['list_files', 'search'] as const) {
      const args = tool === 'search' ? { text: 'SECRET', path: '../outside' } : { path: '../outside' }
      const res = await rpc(server, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      })
      expect(res.json?.result).toEqual({
        content: [{ type: 'text', text: CODEX_FILES_UNIFORM_ERROR }],
        isError: true,
      })
    }
  })

  it('enforces file-count, match-count, and output-byte caps', async () => {
    const { server, workspace } = await setupServer()
    const manyDir = join(workspace, 'many')
    await mkdir(manyDir, { recursive: true })
    await Promise.all(Array.from({ length: 520 }, (_, i) =>
      writeFile(join(manyDir, `f-${String(i).padStart(4, '0')}.txt`), `NEEDLE line ${i}\n`)))
    await writeFile(join(workspace, 'large.txt'), `${'x'.repeat(2000)}\n`.repeat(200))

    const listed = await rpc(server, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_files', arguments: { path: 'many' } },
    })
    const listedLines = ((listed.json?.result as { content: Array<{ text: string }> }).content[0]!.text).split('\n')
    expect(listedLines.length).toBeLessThanOrEqual(501)

    const searched = await rpc(server, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search', arguments: { text: 'NEEDLE', path: 'many' } },
    })
    const matchLines = ((searched.json?.result as { content: Array<{ text: string }> }).content[0]!.text).split('\n')
    expect(matchLines.length).toBeLessThanOrEqual(200)

    const bigRead = await rpc(server, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'read_file', arguments: { path: 'large.txt' } },
    })
    const bigText = (bigRead.json?.result as { content: Array<{ text: string }> }).content[0]!.text
    expect(Buffer.byteLength(bigText, 'utf8')).toBeLessThanOrEqual(256 * 1024 + 64)
    expect(bigText).toContain('[truncated]')
  })
})
