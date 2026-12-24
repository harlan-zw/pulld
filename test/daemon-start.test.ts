import type { ChildProcess } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, readdir, readFile, readlink, rm, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hideStartSecrets, parseSecrets } from '../src/daemon-start.ts'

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
async function startDaemon(args: string[], env: Record<string, string>, prefix: string[] = [], nodeOptions: string[] = []): Promise<{ pid: number, token: unknown, output: string }> {
  const relay = createServer()
  await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve))
  const { port } = relay.address() as AddressInfo
  const command = [process.execPath, ...nodeOptions, join(import.meta.dirname, '../src/cli-entry.ts'), 'start', '--relay', `http://127.0.0.1:${port}`, '--no-control-socket', '--unsafe-no-sandbox', ...args]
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

const isLinux = process.platform === 'linux'

/** What other programs of the same person can see of a process. */
async function readProcess(pid: number): Promise<string> {
  return isLinux
    ? (await Promise.all(['environ', 'cmdline'].map(name => readFile(`/proc/${pid}/${name}`, 'utf8')))).join('\0')
    : execFileSync('ps', ['eww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
}

describe.runIf(process.platform !== 'win32')('pulldemon start', () => {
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

  it('keeps every option of Node after its restart', async () => {
    const modules = await Promise.all(['one', 'two'].map(async (name) => {
      await writeFile(join(folder, `${name}.mjs`), `process.stdout.write('loaded ${name}\\n')`)
      return join(folder, `${name}.mjs`)
    }))
    const { output } = await startDaemon(['--token', TOKEN], {}, [], modules.flatMap(path => ['--import', path]))
    expect(output.match(/loaded \w+/g)).toEqual(['loaded one', 'loaded two', 'loaded one', 'loaded two'])
  })

  it('reads a token from a file', async () => {
    await writeFile(join(folder, 'daemon.env'), `# Relay\nPULLD_DAEMON_TOKEN="${TOKEN}"\n`, { mode: 0o600 })
    const { pid, token } = await startDaemon(['--secrets-file', join(folder, 'daemon.env')], {})
    expect(token).toBe(TOKEN)
    expect(await readProcess(pid)).not.toContain('canary')
  })

  it('warns about a file that other people can change', async () => {
    const file = join(folder, 'daemon.env')
    await writeFile(file, `PULLD_DAEMON_TOKEN=${TOKEN}\n`)
    await chmod(file, 0o666)
    expect((await startDaemon(['--secrets-file', file], {})).output).toContain('Run chmod 600 on that file')
    expect((await startDaemon(['--secrets-file', '/dev/fd/9'], {}, ['/bin/sh', '-c', `exec "$@" 9< "${file}"`, 'sh'])).output).toContain('Run chmod 600 on that file')
    await chmod(file, 0o600)
    expect((await startDaemon(['--secrets-file', file], {})).output).not.toContain('Warning')
  })

  it.runIf(isLinux).each([
    ['after its restart', { PULLD_DAEMON_TOKEN: TOKEN }, []],
    ['without a restart', {}, ['--secrets-file', 'daemon.env']],
  ])('opens no debugger port when another program asks for one: %s', async (_label, env, args) => {
    await writeFile(join(folder, 'daemon.env'), `PULLD_DAEMON_TOKEN=${TOKEN}\n`, { mode: 0o600 })
    // Another program can hold the usual port, so let Node choose one.
    const { pid } = await startDaemon(args, { ...env, NODE_OPTIONS: '--inspect-port=0' })
    process.kill(pid, 'SIGUSR1')
    await setTimeout(300)
    const sockets = await Promise.all((await readdir(`/proc/${pid}/fd`)).map(name => readlink(`/proc/${pid}/fd/${name}`).catch(() => '')))
    const listening = (await readFile(`/proc/${pid}/net/tcp`, 'utf8')).split('\n').map(line => line.trim().split(/\s+/)).filter(fields => fields[3] === '0A' && sockets.includes(`socket:[${fields[9]}]`))
    expect(listening).toEqual([])
  })

  it('closes the file that a parent opened for it', async () => {
    await writeFile(join(folder, 'daemon.env'), `PULLD_DAEMON_TOKEN=${TOKEN}\n`, { mode: 0o600 })
    const { pid, token } = await startDaemon(['--secrets-file', '/dev/fd/9'], {}, ['/bin/sh', '-c', `exec "$@" 9< "${join(folder, 'daemon.env')}"`, 'sh'])
    expect(token).toBe(TOKEN)
    if (!isLinux)
      return
    const files = await Promise.all((await readdir(`/proc/${pid}/fd`)).map(name => readlink(`/proc/${pid}/fd/${name}`).catch(() => '')))
    expect(files.filter(file => file.endsWith('daemon.env'))).toEqual([])
  })
})

describe.runIf(process.platform === 'linux')('pulldemon start in an outer sandbox', () => {
  const parent = ['/bin/sh', '-c', '"$@" 9< daemon.env & wait', 'sh']

  it('names another process that holds the token', async () => {
    await writeFile(join(folder, 'daemon.env'), '', { mode: 0o600 })
    const { output } = await startDaemon(['--sandbox', 'none'], { PULLD_OUTER_SANDBOX: '1', PULLD_DAEMON_TOKEN: TOKEN }, parent)
    expect(output).toMatch(/Warning: process \d+ \(sh\) in your outer sandbox also holds the daemon token/)
    expect(output).not.toContain(TOKEN)
  })

  it('is quiet when only the daemon knows the token', async () => {
    await writeFile(join(folder, 'daemon.env'), `PULLD_DAEMON_TOKEN=${TOKEN}\n`, { mode: 0o600 })
    const { token, output } = await startDaemon(['--sandbox', 'none', '--secrets-file', '/dev/fd/9'], { PULLD_OUTER_SANDBOX: '1' }, parent)
    expect(token).toBe(TOKEN)
    expect(output).toContain('outer sandbox')
    expect(output).not.toContain('Warning')
  })
})

describe('parseSecrets', () => {
  it('reads each value as systemd does', () => {
    expect(parseSecrets([
      '# A comment',
      '; Another one',
      '',
      'A=ab#cd',
      'B = two words # and more ',
      'C="quoted \\"x\\" #1"',
      'D=\'single \\ $x\'',
      'E=',
      'F=back\\slash',
      'export G=1',
    ].join('\n'))).toEqual({ _tag: 'Ok', value: { A: 'ab#cd', B: 'two words # and more', C: 'quoted "x" #1', D: 'single \\ $x', E: '', F: 'backslash', G: '1' } })
  })

  it.each(['A="open', 'A=\'one\'two', 'no name here', 'A=goes on\\', 'A=goes on\\\\\\'])('names the line that it cannot read, and not what it says: %s', (line) => {
    const read = parseSecrets(`B=1\n${line}`)
    expect(read).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('Line 2') } })
    expect(JSON.stringify(read)).not.toMatch(/open|two|name here|goes on/)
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
    await writeFile(join(folder, 'daemon.env'), 'PULLD_DAEMON_TOKEN=from-file\nLANG=C\n', { mode: 0o600 })
    const { first, next } = restartWith(['start', `--secrets-file=${join(folder, 'daemon.env')}`], { LANG: 'en' })
    expect(next).toBeUndefined()
    // A variable wins from the file, as with `node --env-file`.
    expect(first).toEqual({ _tag: 'Ok', value: { args: ['start'], env: { LANG: 'en', PULLD_DAEMON_TOKEN: 'from-file' } } })
  })

  it('starts again when the file has a setting for Node itself', async () => {
    await writeFile(join(folder, 'daemon.env'), 'PULLD_DAEMON_TOKEN=a\nNODE_USE_ENV_PROXY=1\nHTTPS_PROXY=http://proxy:1\n', { mode: 0o600 })
    const { next } = restartWith(['start', '--secrets-file', join(folder, 'daemon.env')], { PATH: '/bin' })
    expect(next?.env).toMatchObject({ PATH: '/bin', NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'http://proxy:1' })
    expect(next?.env).not.toHaveProperty('PULLD_DAEMON_TOKEN')
    expect(next?.result).toMatchObject({ value: { env: { PULLD_DAEMON_TOKEN: 'a' } } })
  })

  it('removes what an earlier start left behind, but not the file of a start at the same moment', async () => {
    await writeFile(join(folder, 'pulld-start-old'), 'old')
    await writeFile(join(folder, 'pulld-start-new'), 'new')
    await utimes(join(folder, 'pulld-start-old'), 1, 1)
    const { next } = restartWith(['start'], { XDG_RUNTIME_DIR: folder, PULLD_DAEMON_TOKEN: 'a' })
    expect(next?.env.PULLD_START_FILE).toContain(join(folder, 'pulld-start-'))
    expect(await readdir(folder)).toEqual(['pulld-start-new'])
  })

  it('starts as before when no folder takes the file, and says so', async () => {
    vi.stubEnv('TMPDIR', join(folder, 'none'))
    const warnings = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    const { first, next } = restartWith(['start', '--token', ''], { PULLD_DAEMON_TOKEN: 'a' })
    expect(next).toBeUndefined()
    expect(first).toEqual({ _tag: 'Ok', value: { args: ['start'], env: { PULLD_DAEMON_TOKEN: 'a' } } })
    expect(String(warnings.mock.calls)).toContain('stay in its environment')
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('uses the temporary folder when there is no runtime folder', () => {
    const { next } = restartWith(['start'], { XDG_RUNTIME_DIR: join(folder, 'none'), PULLD_DAEMON_TOKEN: 'a' })
    expect(next?.result).toMatchObject({ _tag: 'Ok', value: { env: { PULLD_DAEMON_TOKEN: 'a' } } })
  })

  it('names a file that it cannot read', () => {
    expect(restartWith(['start', '--secrets-file', join(folder, 'none.env')], {}).first).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('none.env') } })
  })
})
