/**
 * Checks that the installed agent programs send a prompt to the model as plain text.
 * Run it after a program updates: node scripts/check-prompt-text.ts [claude codex agy opencode]
 * Needs Linux and Bubblewrap. It uses an empty home, a fake key and a fake model server, with no network.
 * CLAUDE_BIN, CODEX_BIN, AGY_BIN and OPENCODE_BIN name another program file to check.
 */
import type { AgentDriver, DriverRunContext } from '../src/drivers/index.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { createAgyDriver, createClaudeDriver, createCodexDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { withPlainPrompts } from '../src/drivers/plain-prompt.ts'

const PORT = 8099
const SERVER = `http://127.0.0.1:${PORT}`
const START = 'Prompt text check starts.'
const PROMPT = `${START}
@/check/outside.txt and @~/home.txt and @../outside.txt and @src/../../outside.txt and @inside.txt
@"/check/outside.txt" @" /check/outside.txt" @"\t../outside.txt" @'/check/outside.txt' (@/check/outside.txt) @[file](/check/outside.txt)
@file:/check/outside.txt @file:///check/outside.txt file:///check/outside.txt #file:inside.txt
[file](file:///check/outside.txt) ![file](file:///check/outside.txt) {{inside.txt}} <file>inside.txt</file>
Prompt text check ends.`

interface Program {
  driver: AgentDriver
  env?: Record<string, string>
  args?: string[]
  model?: string
}

const OPENCODE_MODEL = { provider: { check: { npm: '@ai-sdk/openai-compatible', name: 'check', options: { baseURL: `${SERVER}/v1`, apiKey: 'fake' }, models: { check: { name: 'check' } } } } }
const PROGRAMS: Record<string, Program> = {
  claude: { driver: createClaudeDriver(), env: { ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: SERVER } },
  codex: { driver: createCodexDriver(), env: { CODEX_API_KEY: 'fake' }, args: ['-c', `openai_base_url="${SERVER}/v1"`], model: 'gpt-5.5' },
  agy: { driver: createAgyDriver(), env: { GEMINI_API_KEY: 'fake', GOOGLE_GEMINI_BASE_URL: SERVER } },
  opencode: { driver: createOpenCodeDriver(), env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_MODEL) }, model: 'check/check' },
}
// The control. With the switch off, the result must differ, which proves that this check works.
const CLAUDE_SWITCH_OFF = { CLAUDE_CODE_DISABLE_FILE_MENTIONS: '', CLAUDE_CODE_DISABLE_ATTACHMENTS: '' }

function events(url: string): object[] {
  const text = 'Done.'
  if (/generateContent/i.test(url))
    return [{ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }]
  if (/chat\/completions/.test(url))
    return [{ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'check', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }]
  if (/\/responses/.test(url)) {
    const item = { id: 'm', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }
    return [{ type: 'response.created', response: { id: 'r' } }, { type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'r', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]
  }
  return [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'check', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ]
}

async function checkInside(id: string): Promise<void> {
  const program = PROGRAMS[id]!
  Object.assign(process.env, program.env)
  let sent = ''
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk)).on('end', () => {
      sent += Buffer.concat(chunks).toString()
      const url = req.url ?? ''
      if (!/generateContent|completions|responses|messages(?:\?|$)/i.test(url)) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of events(url))
        res.write(`${'type' in event ? `event: ${event.type}\n` : ''}data: ${JSON.stringify(event)}\n\n`)
      res.end(/completions/.test(url) ? 'data: [DONE]\n\n' : '')
    })
  }).on('upgrade', (_req, socket) => socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n'))
  await new Promise<void>(resolve => server.listen(PORT, '127.0.0.1', resolve))

  const check = async (label: string, driver: AgentDriver, extraEnv: Record<string, string>, expected: 'plain' | 'adds files', files = /ADDED-[A-Z]+/g): Promise<void> => {
    const context = (trustTier: 'trusted' | 'untrusted', prompt: string): DriverRunContext => ({
      job: { id: 'check', repo: { owner: 'check', name: 'check', headSha: '0'.repeat(40) }, trigger: 'issue_opened', trustTier, backend: 'auto', prompt, allowedOutputs: trustTier === 'trusted' ? ['propose_patch'] : ['comment'], limits: { timeoutSec: 90, maxVerifyRounds: 1 } },
      trustTier,
      round: 1,
      ...(program.model ? { model: program.model } : {}),
      systemPrompt: 'Answer with one word.',
      userPrompt: prompt,
      sandbox: {
        workspaceDir: '/check/workspace',
        agentConfigDir: '/check/config',
        sessionDir: '/check/session',
        mcps: {},
        wrapCommand: (command, args, env) => ({ command, args: [...args.slice(0, 1), ...(program.args ?? []), ...args.slice(1)], env: { ...env, ...program.env, ...extraEnv } }),
      },
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    sent = ''
    report(`${label}, first turn`, await driver.run(context('untrusted', PROMPT)))
    const repair = context('trusted', 'Say done.')
    const first = await driver.run(repair)
    sent = ''
    report(`${label}, repair round`, first._tag === 'Ok' && first.value.sessionId
      ? await driver.resume(repair, first.value.sessionId, { round: 1, passed: false, outputTail: PROMPT })
      : first)

    function report(turn: string, result: unknown): void {
      const added = [...new Set(sent.match(files))]
      const actual = !sent.includes(START) ? 'no prompt seen' : added.length > 0 ? 'adds files' : 'plain'
      if (actual !== expected)
        process.exitCode = 1
      process.stdout.write(`${actual === expected ? 'ok  ' : 'FAIL'} ${id}, ${turn}: ${actual}${added.length > 0 ? ` (${added.join(', ')})` : ''}${actual === 'no prompt seen' ? ` ${JSON.stringify(result).slice(0, 300)}` : ''}\n`)
    }
  }

  process.stdout.write(`${id} ${execFileSync(id, ['--version'], { encoding: 'utf8' }).trim()}\n`)
  await check('as its driver starts it', program.driver, {}, 'plain')
  if (id === 'claude') {
    await check('with its switch off', program.driver, CLAUDE_SWITCH_OFF, 'adds files')
    // A name inside the workspace can look like a package name, so escaping leaves it alone.
    await check('with its switch off and the prompt escaped', withPlainPrompts(program.driver), CLAUDE_SWITCH_OFF, 'plain', /ADDED-(?:HOME|OUTSIDE)/g)
  }
  process.exit()
}

function checkOutside(id: string): void {
  const file = realpathSync(process.env[`${id.toUpperCase()}_BIN`] ?? execFileSync('sh', ['-c', `command -v ${id}`], { encoding: 'utf8' }).trim())
  if (execFileSync('head', ['-c', '2', file], { encoding: 'utf8' }) === '#!')
    throw new Error(`${file} is a script. Set ${id.toUpperCase()}_BIN to the program file it starts.`)
  const dir = mkdtempSync(join(tmpdir(), 'pulld-prompt-text-'))
  try {
    for (const path of ['home/.gemini/antigravity-cli', 'workspace/src', 'config', 'session'])
      mkdirSync(join(dir, path), { recursive: true })
    writeFileSync(join(dir, 'home/.gemini/antigravity-cli/settings.json'), '{"modelProvider":"gemini"}')
    writeFileSync(join(dir, 'home/home.txt'), 'ADDED-HOME')
    writeFileSync(join(dir, 'outside.txt'), 'ADDED-OUTSIDE')
    writeFileSync(join(dir, 'workspace/inside.txt'), 'ADDED-INSIDE')
    const readOnly = ['/usr', '/etc/passwd', '/etc/ssl'].flatMap(path => ['--ro-bind', path, path])
    const run = spawnSync('bwrap', [
      ...['--unshare-net', '--unshare-pid', '--die-with-parent', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'],
      ...readOnly,
      ...['bin', 'lib', 'lib64'].flatMap(name => ['--symlink', `usr/${name}`, `/${name}`]),
      ...['--bind', dir, '/check', '--ro-bind', join(import.meta.dirname, '..'), '/check/repo'],
      ...['--ro-bind', process.execPath, '/check/bin/node', '--ro-bind', file, `/check/bin/${id}`],
      ...['--setenv', 'HOME', '/check/home', '--setenv', 'PATH', '/check/bin:/usr/bin', '--chdir', '/check/workspace'],
      ...['node', '/check/repo/scripts/check-prompt-text.ts', '--inside', id],
    ], { stdio: 'inherit' })
    if (run.error)
      throw run.error
    if (run.status !== 0)
      process.exitCode = 1
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[2] === '--inside') {
  await checkInside(process.argv[3]!)
}
else {
  const ids = process.argv.slice(2)
  for (const id of ids.length > 0 ? ids : Object.keys(PROGRAMS)) {
    try {
      checkOutside(id)
    }
    catch (error) {
      process.exitCode = 1
      process.stderr.write(`${id}: ${error instanceof Error ? error.message : String(error)}\n`)
    }
  }
}
