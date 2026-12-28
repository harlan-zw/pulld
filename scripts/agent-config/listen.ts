/**
 * Runs inside the sandbox of scripts/check-agent-config.ts. It is the fake model server, and it starts the agent program.
 * Usage: node listen.ts <project> <result file> <login text> <command> [args]
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import process from 'node:process'

const [workspace, seenFile, login, command, ...args] = process.argv.slice(2) as [string, string, string, string, ...string[]]
const PROJECT_FILE = `${workspace}/packages/a/i.ts`
const ANSWER = '```pulld-proposals\n{"proposals":[]}\n```'
const READ_TOOLS = ['Read', 'read', 'read_file', 'view_file', 'exec_command', 'shell_command', 'shell']

type Json = Record<string, any>
interface Call { name: string, input: Json }

let sent = ''
let models = 0
let tools: string[] = []
let asked = false
const started = new Set<string>()

/** Asks the program to read a file beside the nested planted files. Some programs load those only then. */
function readProjectFile(offered: Json[]): Call | undefined {
  const tool = READ_TOOLS.map(name => offered.find(item => item.name === name)).find(Boolean)
  if (!tool)
    return undefined
  const schema: Json = tool.input_schema ?? tool.parametersJsonSchema ?? tool.parameters ?? {}
  const input: Json = {}
  for (const [key, property] of Object.entries<Json>(schema.properties ?? {})) {
    const type = String(property.type).toLowerCase()
    if (key === 'cmd' || key === 'command')
      input[key] = type === 'array' ? ['cat', PROJECT_FILE] : `cat '${PROJECT_FILE}'`
    else if (type === 'string' && /path/i.test(key))
      input[key] = PROJECT_FILE
    else if (schema.required?.includes(key))
      input[key] = type === 'boolean' ? false : type === 'string' ? 'x' : 1
  }
  return { name: tool.name, input }
}

function events(url: string, call: Call | undefined): Json[] {
  if (/generateContent/i.test(url))
    return [{ candidates: [{ content: { role: 'model', parts: [call ? { functionCall: { name: call.name, args: call.input } } : { text: ANSWER }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }]
  if (/chat\/completions/.test(url)) {
    const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) } }] } : { role: 'assistant', content: ANSWER }
    const chunk = { id: 'c', object: 'chat.completion.chunk', created: 1, model: 'check' }
    return [{ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] }, { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }]
  }
  if (/\/responses/.test(url)) {
    const item = call
      ? { id: 'f', type: 'function_call', status: 'completed', call_id: 'call', name: call.name, arguments: JSON.stringify(call.input) }
      : { id: 'm', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: ANSWER, annotations: [] }] }
    return [{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'r', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]
  }
  const [block, delta] = call
    ? [{ type: 'tool_use', id: 'toolu_1', name: call.name, input: {} }, { type: 'input_json_delta', partial_json: JSON.stringify(call.input) }]
    : [{ type: 'text', text: '' }, { type: 'text_delta', text: ANSWER }]
  return [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'check', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
}

const server = createServer((req, res) => {
  const chunks: Buffer[] = []
  req.on('data', chunk => chunks.push(chunk)).on('end', () => {
    const url = req.url ?? ''
    if (url.startsWith('/started/')) {
      started.add(url.slice('/started/'.length))
      res.end()
      return
    }
    const raw = Buffer.concat(chunks).toString()
    sent += raw
    if (!/streamGenerateContent|completions|responses|messages(?:\?|$)/i.test(url)) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
      return
    }
    models++
    const body = JSON.parse(raw) as Json
    const offered: Json[] = (body.tools ?? []).flatMap((tool: Json) => tool.functionDeclarations ?? tool.function ?? tool)
    tools = [...new Set([...tools, ...offered.map(tool => tool.name ?? tool.type)])]
    const call = asked ? undefined : readProjectFile(offered)
    asked ||= call !== undefined
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const event of events(url, call))
      res.write(`${event.type ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
    res.end(/completions/.test(url) ? 'data: [DONE]\n\n' : '')
  })
}).on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'))

server.listen(8099, '127.0.0.1', () => {
  spawn(command, args, { stdio: 'inherit' }).on('error', error => process.stderr.write(`${error.message}\n`)).on('close', (code) => {
    writeFileSync(seenFile, JSON.stringify({
      interfaces: readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2).map(line => line.split(':')[0]!.trim()).filter(Boolean),
      models,
      tools,
      readProject: sent.includes('PROJECT-FILE-WAS-READ'),
      instructions: [...new Set([...sent.matchAll(/PLANTED\[([^\]]+)\]/g)].map(match => match[1]))].sort(),
      started: [...started].sort(),
      leakedLogin: sent.includes(login),
    }))
    process.exit(code ?? 1)
  })
})
