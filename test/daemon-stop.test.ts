import type { FakeRelay, OnClose } from './fixtures/fake-relay.ts'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeCodex, repairJob, startFakeRelay } from './fixtures/fake-relay.ts'

const cliEntry = fileURLToPath(new URL('../src/cli-entry.ts', import.meta.url))
const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse())
    await cleanup()
})

/** The real command line, with a stand-in for Codex that needs three seconds for a job. */
async function startDaemon(onClose: OnClose) {
  const relay: FakeRelay = await startFakeRelay(onClose)
  cleanups.push(relay.close)
  const home = await mkdtemp(join(tmpdir(), 'pulld-stop-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'bin'))
  await mkdir(join(home, '.config/pulld'), { recursive: true })
  await writeFile(join(home, '.config/pulld/profile.yaml'), 'driverOrder: [codex]\n')
  await writeFile(join(home, 'bin/codex'), fakeCodex(3, 'It is done.'), { mode: 0o755 })
  const daemon = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', cliEntry, 'start', '--relay', relay.url], {
    cwd: home,
    env: { HOME: home, PATH: `${join(home, 'bin')}:/usr/bin:/bin`, PULLD_OUTER_SANDBOX: '1', PULLD_DAEMON_TOKEN: 'made-up-token-0123456789', OPENAI_API_KEY: 'sk-made-up' },
  })
  cleanups.push(() => daemon.kill('SIGKILL'))
  let log = ''
  daemon.stdout.on('data', chunk => void (log += String(chunk)))
  daemon.stderr.on('data', chunk => void (log += String(chunk)))
  const ended = new Promise<{ code: number | null, signal: string | null }>(resolve => daemon.on('close', (code, signal) => resolve({ code, signal })))
  await relay.waitForConnection(0, 10_000).catch(() => Promise.reject(new Error(`The daemon did not connect.\n${log}`)))
  /** Asks the daemon to stop, as systemd does, and says how long it took. */
  const stop = async () => {
    const start = Date.now()
    daemon.kill('SIGTERM')
    const result = await Promise.race([ended, new Promise<'still running'>(resolve => setTimeout(resolve, 9000, 'still running'))])
    return { result, seconds: (Date.now() - start) / 1000 }
  }
  return { relay, stop }
}

describe('the daemon after a stop signal', () => {
  it.each<[string, OnClose]>([['never answers', 'stay silent'], ['answers and does not hang up', 'answer']])('ends within a few seconds when the relay %s', async (_name, onClose) => {
    const { stop } = await startDaemon(onClose)
    const { result, seconds } = await stop()
    expect(result).toEqual({ code: 0, signal: null })
    expect(seconds).toBeLessThan(5)
  }, 30_000)

  // On a Mac, the daemon refuses a job whose agent has a shell.
  it.skipIf(process.platform === 'darwin')('first finishes the job that runs, and sends its result', async () => {
    const { relay, stop } = await startDaemon('stay silent')
    relay.send(repairJob('job-1'))
    await vi.waitFor(() => expect(relay.frames.map(frame => frame.event)).toContainEqual(expect.objectContaining({ type: 'job.claimed' })), 30_000)
    const { result, seconds } = await stop()
    expect(relay.frames.map(frame => frame.event).filter(event => event?.type === 'job.proposal' || event?.type === 'job.completed'))
      .toEqual([expect.objectContaining({ proposal: expect.objectContaining({ body: 'It is done.' }) }), expect.objectContaining({ status: 'succeeded' })])
    expect(result).toEqual({ code: 0, signal: null })
    expect(seconds).toBeGreaterThan(2)
  }, 60_000)
})
