import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { join } from 'node:path'

/*
 * Stands in for Anthropic, so the real Claude Code runs without a model and without the internet.
 * Claude reaches it through HTTPS_PROXY. It asks Claude to use the tools that a test names, and then
 * returns an empty review. It records which fake login each request held, never the login itself.
 */

export interface ToolRequest { name: string, input: Record<string, unknown> }
export interface ToolAnswer { name: string, input: Record<string, unknown>, refused: boolean, text: string }

export interface FakeAnthropic {
  proxy: string
  /** The certificate that Claude must trust, through NODE_EXTRA_CA_CERTS. */
  certificate: string
  /** Names of the fake logins that asked a model, such as `KEYCHAIN` for `sk-ant-oat01-FAKE-KEYCHAIN`. `ENDED` cannot be renewed. */
  logins: string[]
  /** Names of the fake logins that were renewed. */
  renewed: string[]
  toolNames: Set<string>
  answers: ToolAnswer[]
  otherHosts: string[]
  close: () => void
}

const OURS = /(?:^|\.)(?:anthropic\.com|claude\.com|claude\.ai):443$/
const nameLogin = (text: string): string => /FAKE-([A-Z]+)/.exec(text)?.[1] ?? 'none'

function createCertificate(folder: string): { key: string, cert: string, certificate: string } {
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: folder, stdio: 'pipe' })
  // A config of our own. OpenSSL 1.1 adds the same extensions again from its default one, and Claude refuses that.
  writeFileSync(join(folder, 'ca.cnf'), '[req]\ndistinguished_name=name\nx509_extensions=ca\nprompt=no\n[name]\nCN=Pulldemon test\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\nsubjectKeyIdentifier=hash\n')
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', 'ca.key', '-out', 'ca.pem', '-config', 'ca.cnf')
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'api.key', '-out', 'api.csr', '-subj', '/CN=api.anthropic.com')
  writeFileSync(join(folder, 'names'), 'subjectAltName=DNS:*.anthropic.com,DNS:*.claude.com,DNS:claude.com,DNS:claude.ai\nextendedKeyUsage=serverAuth\n')
  openssl('x509', '-req', '-in', 'api.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2', '-extfile', 'names', '-out', 'api.pem')
  return { key: readFileSync(join(folder, 'api.key'), 'utf8'), cert: readFileSync(join(folder, 'api.pem'), 'utf8'), certificate: join(folder, 'ca.pem') }
}

/** `endless` asks for the same tools again and again, so the review never ends by itself. A renewal takes `renewalMs`. */
export async function startFakeAnthropic(folder: string, tools: ToolRequest[], finalText: string, { endless = false, renewalMs = 0 } = {}): Promise<FakeAnthropic> {
  const { key, cert, certificate } = createCertificate(folder)
  const seen: Omit<FakeAnthropic, 'proxy' | 'close'> = { certificate, logins: [], renewed: [], toolNames: new Set(), answers: [], otherHosts: [] }
  const answered = new Set<string>()

  const respond = (request: IncomingMessage, body: string, response: ServerResponse): void => {
    const json = (status: number, value: unknown) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    if (request.url?.endsWith('/oauth/token')) {
      if (nameLogin(body) === 'ENDED') {
        json(400, { error: 'invalid_grant', error_description: 'Refresh token not found or invalid' })
        return
      }
      seen.renewed.push(nameLogin(body))
      // The new login exists from now on, also when nobody waits for the answer.
      setTimeout(json, renewalMs, 200, { token_type: 'Bearer', access_token: 'sk-ant-oat01-FAKE-RENEWED', refresh_token: 'sk-ant-ort01-FAKE-RENEWED', expires_in: 28_800, scope: 'user:inference user:profile' })
      return
    }
    if (!request.url?.startsWith('/v1/messages')) {
      json(404, { type: 'error', error: { type: 'not_found_error', message: 'Not here.' } })
      return
    }
    const login = nameLogin(String(request.headers.authorization ?? ''))
    seen.logins.push(login)
    if (login === 'EXPIRED' || login === 'ENDED') {
      json(401, { type: 'error', error: { type: 'authentication_error', message: 'OAuth token has expired.' } })
      return
    }
    const input = JSON.parse(body) as { model: string, stream?: boolean, tools?: { name: string }[], messages: { content: string | { type: string, tool_use_id?: string, is_error?: boolean, content?: unknown }[] }[] }
    for (const tool of input.tools ?? [])
      seen.toolNames.add(tool.name)
    const results = input.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'tool_result') : [])
    for (const result of results) {
      const id = result.tool_use_id ?? ''
      const tool = tools[Number(id.split('_')[1])]
      // Claude sends the older results again with each request.
      if (tool && !answered.has(id))
        seen.answers.push({ ...tool, refused: result.is_error === true, text: typeof result.content === 'string' ? result.content : JSON.stringify(result.content) })
      answered.add(id)
    }
    // `/code-review` counts only when its reviewer opened the patch and got its lines, so it does that first.
    const isOwnReview = body.includes('Review target: ')
    const readPatch = isOwnReview ? [{ type: 'tool_use', id: `toolu_patch_${seen.logins.length}`, name: 'Read', input: { file_path: '.pulld-diff.patch' } }] : []
    const useTools = (input.tools ?? []).length > 0 && (endless || results.length === 0) && readPatch.length + tools.length > 0
    const content = useTools
      ? [...readPatch, ...tools.map((tool, index) => ({ type: 'tool_use', id: `toolu_${index}_${seen.logins.length}`, name: tool.name, input: tool.input }))]
      // `/code-review` wants a plain list of problems. This one is empty.
      : [{ type: 'text', text: isOwnReview ? '[]' : finalText }]
    const message = { id: 'msg_fake', type: 'message', role: 'assistant', model: input.model, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
    const stopReason = useTools ? 'tool_use' : 'end_turn'
    if (!input.stream) {
      json(200, { ...message, content, stop_reason: stopReason })
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type: string, data: Record<string, unknown>) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    send('message_start', { message: { ...message, content: [], stop_reason: null } })
    for (const [index, block] of content.entries()) {
      const isText = 'text' in block
      send('content_block_start', { index, content_block: isText ? { type: 'text', text: '' } : { ...block, input: {} } })
      send('content_block_delta', { index, delta: isText ? { type: 'text_delta', text: block.text } : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
      send('content_block_stop', { index })
    }
    send('message_delta', { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 1 } })
    send('message_stop', {})
    response.end()
  }

  const api = createTlsServer({ key, cert }, (request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => respond(request, Buffer.concat(chunks).toString('utf8'), response))
  })
  const proxy = createServer((_request, response) => response.writeHead(403).end())
  proxy.on('connect', (request, socket) => {
    socket.on('error', () => {})
    if (!OURS.test(request.url ?? '')) {
      seen.otherHosts.push(request.url ?? '')
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      return
    }
    socket.write('HTTP/1.1 200 OK\r\n\r\n')
    api.emit('connection', socket)
  })
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  return Object.assign(seen, {
    proxy: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
    close: () => {
      proxy.closeAllConnections()
      proxy.close()
    },
  })
}
