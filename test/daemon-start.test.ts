import type { ChildProcess } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hideStartSecrets } from '../src/daemon-start.ts'

const TOKEN = 'relay-token-canary'
let folder: string
const running: ChildProcess[] = []

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pulld-daemon-start-'))
})
afterEach(async () => {
  // A minus sign stops the whole group, so also a daemon below a shell.
  for (const child of running.splice(0))
    process.kill(-child.pid!, 'SIGKILL')
  await rm(folder, { recursive: true, force: true })
})

/** Reads the text of the first message that a client sends. */
function readFirstMessage(data: Buffer): string | undefined {
  const isLong = (data[1]! & 127) === 126
  const start = (isLong ? 4 : 2) + 4
  const length = isLong ? data.readUInt16BE(2) : data[1]! & 127
  return data.length < start + length ? undefined : String.fromCharCode(...data.subarray(start, start + length).map((byte, i) => byte ^ data[start - 4 + i % 4]!))
}

/** Starts the real command, and waits for its first message to the relay. */
async function startDaemon(args: string[], env: Record<string, string>, prefix: string[] = []): Promise<{ pid: number, token: unknown, output: string }> {
  const relay = createServer()
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
  const { port } = relay.address() as AddressInfo
  const command = [process.execPath, join(import.meta.dirname, '../src/cli-entry.ts'), 'start', '--relay', `http://127.0.0.1:${port}`, '--no-control-socket', '--unsafe-no-sandbox', ...args]
  const [program, ...rest] = [...prefix, ...command]
  const child = spawn(program!, rest, { cwd: folder, detached: true, env: { PATH: '/usr/bin:/bin', HOME: folder, TMPDIR: folder, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  running.push(child)
  let output = ''
  for (const stream of [child.stdout, child.stderr])
    stream.on('data', (chunk: unknown) => output += String(chunk))
  return new Promise((resolve, reject) => {
    child.on('exit', code => reject(new Error(`The daemon stopped with ${code}: ${output}`)))
    relay.on('upgrade', (request, socket) => {
      const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      let received = Buffer.alloc(0)
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk])
        const message = received.length > 8 ? readFirstMessage(received) : undefined
        if (message)
          resolve({ pid: child.pid!, token: (JSON.parse(message) as { token?: unknown }).token, output })
      })
      socket.on('error', reject)
    })
  }).finally(() => relay.close()) as Promise<{ pid: number, token: unknown, output: string }>
}

const readProcess = async (pid: number): Promise<string> => (await Promise.all(['environ', 'cmdline'].map(name => readFile(`/proc/${pid}/${name}`, 'utf8')))).join('\0')

describe.runIf(process.platform === 'linux')('pulldemon start', () => {
  it.each([
    ['in the environment', [], { PULLD_DAEMON_TOKEN: TOKEN }],
    ['as an argument', ['--token', TOKEN], {}],
    ['as one argument', [`--token=${TOKEN}`], {}],
  ])('uses a token %s and shows it to no other process', async (_label, args, env) => {
    const { pid, token } = await startDaemon(args, { ...env, OPENAI_API_KEY: 'provider-key-canary' })
    expect(token).toBe(TOKEN)
    const shown = await readProcess(pid)
    expect(shown).toContain(`HOME=${folder}`)
    expect(shown).not.toContain('canary')
    expect((await readdir(folder)).filter(name => name.startsWith('pulld-start-'))).toEqual([])
  })

  it('reads a token from a file', async () => {
    await writeFile(join(folder, 'daemon.env'), `# Relay\nPULLD_DAEMON_TOKEN="${TOKEN}"\n`)
    const { pid, token } = await startDaemon(['--env-file', join(folder, 'daemon.env')], {})
    expect(token).toBe(TOKEN)
    expect(await readProcess(pid)).not.toContain('canary')
  })

  it('closes the file that a parent opened for it', async () => {
    await writeFile(join(folder, 'daemon.env'), `PULLD_DAEMON_TOKEN=${TOKEN}\n`)
    const { pid, token } = await startDaemon(['--env-file', '/dev/fd/9'], {}, ['/bin/sh', '-c', `exec "$@" 9< "${join(folder, 'daemon.env')}"`, 'sh'])
    expect(token).toBe(TOKEN)
    const files = await Promise.all((await readdir(`/proc/${pid}/fd`)).map(name => readlink(`/proc/${pid}/fd/${name}`).catch(() => '')))
    expect(files.filter(file => file.endsWith('daemon.env'))).toEqual([])
  })
})

describe.runIf(process.platform === 'linux')('pulldemon start in an outer sandbox', () => {
  const parent = ['/bin/sh', '-c', '"$@" 9< daemon.env & wait', 'sh']

  it('names another process that holds the token', async () => {
    await writeFile(join(folder, 'daemon.env'), '')
    const { output } = await startDaemon(['--sandbox', 'none'], { PULLD_OUTER_SANDBOX: '1', PULLD_DAEMON_TOKEN: TOKEN }, parent)
    expect(output).toMatch(/Warning: process \d+ \(sh\) in your outer sandbox also holds the daemon token/)
    expect(output).not.toContain(TOKEN)
  })

  it('is quiet when only the daemon knows the token', async () => {
    await writeFile(join(folder, 'daemon.env'), `PULLD_DAEMON_TOKEN=${TOKEN}\n`)
    const { token, output } = await startDaemon(['--sandbox', 'none', '--env-file', '/dev/fd/9'], { PULLD_OUTER_SANDBOX: '1' }, parent)
    expect(token).toBe(TOKEN)
    expect(output).toContain('outer sandbox')
    expect(output).not.toContain('Warning')
  })
})

describe('hideStartSecrets', () => {
  const startAgain = () => {
    throw new Error('It started again.')
  }
  const restartWith = (args: string[], env: NodeJS.ProcessEnv) => {
    let next: { args: readonly string[], env: NodeJS.ProcessEnv, result: ReturnType<typeof hideStartSecrets> } | undefined
    const first = hideStartSecrets(args, env, (nextArgs, nextEnv) => {
      next = { args: nextArgs, env: nextEnv, result: hideStartSecrets(nextArgs, nextEnv, startAgain) }
    })
    return { first, next }
  }

  it('gives every variable to the daemon after the restart', () => {
    const env = { PATH: '/bin', LC_ALL: 'C', PULLD_DAEMON_TOKEN: 'a', OPENAI_API_KEY: 'b', PULLD_OPENCODE_MODEL: 'openai/gpt', NODE_AUTH_TOKEN: 'c', HTTPS_PROXY: 'http://ana:pass@proxy:1' }
    const { next } = restartWith(['start', '--token', 'd', '--pool', 'home'], env)
    expect(next?.args).toEqual(['start', '--pool', 'home'])
    expect(Object.keys(next?.env ?? {}).sort()).toEqual(['LC_ALL', 'PATH', 'PULLD_START_FILE'])
    expect(next?.result).toEqual({ _tag: 'Ok', value: { args: ['start', '--pool', 'home'], env: { ...env, PULLD_DAEMON_TOKEN: 'd' } } })
  })

  it('keeps a proxy that Node itself uses', () => {
    const { next } = restartWith(['start'], { NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://ana:pass@proxy:1', PULLD_DAEMON_TOKEN: 'a' })
    expect(next?.env.HTTPS_PROXY).toBe('http://ana:pass@proxy:1')
  })

  it('does not restart when there is nothing to hide', async () => {
    await writeFile(join(folder, 'daemon.env'), 'PULLD_DAEMON_TOKEN=from-file\nLANG=C\n')
    const { first, next } = restartWith(['start', `--env-file=${join(folder, 'daemon.env')}`], { LANG: 'en' })
    expect(next).toBeUndefined()
    // A variable wins from the file, as with `node --env-file`.
    expect(first).toEqual({ _tag: 'Ok', value: { args: ['start'], env: { LANG: 'en', PULLD_DAEMON_TOKEN: 'from-file' } } })
  })

  it('names a file that it cannot read', () => {
    expect(restartWith(['start', '--env-file', join(folder, 'none.env')], {}).first).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('none.env') } })
  })
})
