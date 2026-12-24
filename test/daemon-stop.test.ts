import type { Socket } from 'node:net'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

const cliEntry = fileURLToPath(new URL('../src/cli-entry.ts', import.meta.url))
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

interface Frame { _tag?: string, event?: { type: string, status?: string, proposal?: { body?: string } } }

/** A relay that keeps each connection open. `answersClose` sends the close frame back, and still does not hang up. */
async function startRelay(answersClose: boolean) {
  const frames: Frame[] = []
  const sockets: Socket[] = []
  const send = (value: unknown) => {
    const body = Buffer.from(JSON.stringify(value))
    sockets.at(-1)!.write(Buffer.concat([body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]))
  }
  const server = createServer((_request, response) => response.writeHead(404).end('{}'))
  server.on('upgrade', (request, socket: Socket) => {
    sockets.push(socket)
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    const protocol = request.headers['sec-websocket-protocol']?.split(',')[0]?.trim()
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ''}\r\n`)
    let data = Buffer.alloc(0)
    socket.on('error', () => {}).on('data', (chunk: Buffer) => {
      data = Buffer.concat([data, chunk])
      for (;;) {
        if (data.length < 2)
          return
        const short = data[1]! & 127
        const start = short === 127 ? 10 : short === 126 ? 4 : 2
        if (data.length < start)
          return
        const length = short === 127 ? Number(data.readBigUInt64BE(2)) : short === 126 ? data.readUInt16BE(2) : short
        if (data.length < start + 4 + length)
          return
        const mask = data.subarray(start, start + 4)
        const body = data.subarray(start + 4, start + 4 + length).map((byte, index) => byte ^ mask[index & 3]!)
        const kind = data[0]! & 15
        data = data.subarray(start + 4 + length)
        if (kind === 1)
          frames.push(JSON.parse(Buffer.from(body).toString()) as Frame)
        else if (kind === 8 && answersClose)
          socket.write(Buffer.from([0x88, 0]))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => {
    sockets.forEach(socket => socket.destroy())
    server.close()
  })
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, frames, send }
}

/** The real command line, with a stand-in for Codex that needs three seconds for a job. */
async function startDaemon(relay: { url: string, frames: Frame[] }) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-stop-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'bin'))
  await mkdir(join(home, '.config/pulld'), { recursive: true })
  await writeFile(join(home, '.config/pulld/profile.yaml'), 'driverOrder: [codex]\n')
  const answer = JSON.stringify({ type: 'turn.completed', message: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'comment', target: 'pr', number: 1, body: 'It is done.' }] })}\n\`\`\``, usage: { input_tokens: 1, output_tokens: 1 } })
  await writeFile(join(home, 'bin/codex'), `#!/bin/sh
case "$1" in --version) echo "codex-cli 0.180.0"; exit 0 ;; login) echo "Logged in using an API key"; exit 0 ;; esac
cat > /dev/null
sleep 3
cat <<'ANSWER'
${answer}
ANSWER
`, { mode: 0o755 })
  const daemon = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cliEntry, 'start', '--relay', relay.url], {
    cwd: home,
    env: { HOME: home, PATH: `${join(home, 'bin')}:/usr/bin:/bin`, PULLD_OUTER_SANDBOX: '1', PULLD_DAEMON_TOKEN: 'made-up-token-0123456789', OPENAI_API_KEY: 'sk-made-up' },
  })
  cleanups.push(() => daemon.kill('SIGKILL'))
  let log = ''
  daemon.stdout.on('data', chunk => void (log += String(chunk)))
  daemon.stderr.on('data', chunk => void (log += String(chunk)))
  const ended = new Promise<{ code: number | null, signal: string | null }>(resolve => daemon.on('close', (code, signal) => resolve({ code, signal })))
  await vi.waitFor(() => expect(relay.frames.some(frame => frame._tag === 'DaemonHello'), log).toBe(true), 10_000)
  /** Asks the daemon to stop, as systemd does, and says how long it took. */
  const stop = async () => {
    const start = Date.now()
    daemon.kill('SIGTERM')
    const result = await Promise.race([ended, new Promise<'still running'>(resolve => setTimeout(resolve, 9000, 'still running'))])
    return { result, seconds: (Date.now() - start) / 1000 }
  }
  return { stop }
}

describe('the daemon after a stop signal', () => {
  it.each([['never answers', false], ['answers and does not hang up', true]])('ends within a few seconds when the relay %s', async (_name, answersClose) => {
    const relay = await startRelay(answersClose)
    const { stop } = await startDaemon(relay)
    const { result, seconds } = await stop()
    expect(result).toEqual({ code: 0, signal: null })
    expect(seconds).toBeLessThan(5)
  }, 30_000)

  // On a Mac, the daemon refuses a job whose agent has a shell.
  it.skipIf(process.platform === 'darwin')('first finishes the job that runs, and sends its result', async () => {
    const relay = await startRelay(false)
    const { stop } = await startDaemon(relay)
    relay.send({ _tag: 'JobAssign', job: { id: 'job-1', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 1 }, trigger: 'repair', trustTier: 'trusted', prompt: 'Read this.', backend: 'codex', allowedOutputs: ['comment'], limits: { timeoutSec: 60 }, metadata: { changeFromInside: true, changeAuthors: ['ana'] } } })
    await vi.waitFor(() => expect(relay.frames.map(frame => frame.event)).toContainEqual(expect.objectContaining({ type: 'job.claimed' })), 30_000)
    const { result, seconds } = await stop()
    expect(relay.frames.map(frame => frame.event).filter(event => event?.type === 'job.proposal' || event?.type === 'job.completed'))
      .toEqual([expect.objectContaining({ proposal: expect.objectContaining({ body: 'It is done.' }) }), expect.objectContaining({ status: 'succeeded' })])
    expect(result).toEqual({ code: 0, signal: null })
    expect(seconds).toBeGreaterThan(2)
  }, 60_000)
})
