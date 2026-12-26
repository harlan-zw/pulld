import type { AddressInfo, Socket } from 'node:net'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { vi } from 'vitest'

export interface DaemonFrame {
  _tag?: string
  drivers?: { kind: string, ready: boolean }[]
  event?: { type: string, status?: string, message?: string, proposal?: { body?: string } }
}

/** What the relay does when the daemon closes the connection. The real one hangs up. */
export type OnClose = 'hang up' | 'answer' | 'stay silent'

/** Packs one file and its change, as GitHub Actions sends them for a review. */
const packChange = () => execFileSync('sh', ['-c', 'cd "$(mktemp -d)" && printf "diff --git a/app.ts b/app.ts\\n--- a/app.ts\\n+++ b/app.ts\\n@@ -1 +1 @@\\n-export const a = 1\\n+export const a = 2\\n" > .pulld-diff.patch && echo "export const a = 2" > app.ts && tar -czf - .pulld-diff.patch app.ts'])

/** Stands in for the relay, for a daemon that runs as its own process. */
export async function startFakeRelay(onClose: OnClose = 'hang up') {
  const sockets: Socket[] = []
  const change = packChange()
  const relay = {
    url: '',
    onClose,
    /** Every message of the daemon, the oldest first. */
    frames: [] as DaemonFrame[],
    connections: () => relay.frames.filter(frame => frame._tag === 'DaemonHello').length,
    /** Waits for one more start of the daemon than `before`. */
    waitForConnection: (before: number, timeout = 25_000) =>
      vi.waitFor(() => {
        if (relay.connections() <= before)
          throw new Error('The daemon did not connect.')
      }, timeout),
    send: (value: unknown) => {
      const body = Buffer.from(JSON.stringify(value))
      sockets.at(-1)!.write(Buffer.concat([body.length < 126 ? Buffer.from([0x81, body.length]) : Buffer.from([0x81, 126, body.length >> 8, body.length & 255]), body]))
    },
    close: () => {
      sockets.forEach(socket => socket.destroy())
      server.close()
    },
  }
  const server = createServer((request, response) => request.url?.startsWith('/v1/snapshots/')
    ? response.writeHead(200, { 'content-type': 'application/gzip' }).end(change)
    : response.writeHead(404).end('{}'))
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
          relay.frames.push(JSON.parse(Buffer.from(body).toString()) as DaemonFrame)
        else if (kind === 8 && relay.onClose === 'answer')
          socket.write(Buffer.from([0x88, 0]))
        else if (kind === 8 && relay.onClose === 'hang up')
          socket.end(Buffer.from([0x88, 0]))
      }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  relay.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return relay
}

export type FakeRelay = Awaited<ReturnType<typeof startFakeRelay>>

/** A repair that only leaves a comment. */
export function repairJob(id: string) {
  return {
    _tag: 'JobAssign',
    job: { id, repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 1 }, trigger: 'repair', trustTier: 'trusted', prompt: 'Read this.', backend: 'codex', allowedOutputs: ['comment'], limits: { timeoutSec: 60 }, metadata: { changeFromInside: true, changeAuthors: ['ana'] } },
  }
}

/** A review of `packChange` with a local model. */
export function reviewJob(id: string, relay: FakeRelay) {
  return {
    _tag: 'JobAssign',
    snapshotToken: 'made-up-snapshot-token',
    job: { id, repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 1 }, trigger: 'pr_review', trustTier: 'untrusted', prompt: 'Review this.', backend: 'http', allowedOutputs: ['post_review'], snapshotUrl: `${relay.url}/v1/snapshots/made-up-snapshot`, limits: { timeoutSec: 60 }, metadata: { changeFromInside: true, changeAuthors: ['ana'] } },
  }
}

/** Stands in for Codex: it needs `seconds` for a job, and `says` can hold shell commands. */
export function fakeCodex(seconds: number, says: string): string {
  const answer = JSON.stringify({ type: 'turn.completed', message: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'comment', target: 'pr', number: 1, body: 'ANSWER' }] })}\n\`\`\``, usage: { input_tokens: 1, output_tokens: 1 } })
  return `#!/bin/sh
case "$1" in --version) echo "codex-cli 0.180.0"; exit 0 ;; login) echo "Logged in using an API key"; exit 0 ;; sandbox) exit 0 ;; esac
case "$*" in *'model_provider="fake"'*) exit 1 ;; esac
cat > /dev/null
sleep ${seconds}
cat <<'END_OF_ANSWER' | sed "s#ANSWER#${says}#"
${answer}
END_OF_ANSWER
`
}
