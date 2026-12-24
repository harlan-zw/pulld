import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeCodex, repairJob, reviewJob, startFakeRelay } from './fixtures/fake-relay.ts'

/*
 * The background service under the real systemd: set it up, give it work, restart it and update it. The key is made
 * up, and stand-ins answer for the relay, the local model and Codex. No model runs.
 * It writes the real service of this user, so it runs only on a throwaway machine: .github/workflows/service.yml.
 */
const enabled = process.env.PULLD_TEST_SERVICE === 'throwaway-machine' && process.env.GITHUB_ACTIONS === 'true' && process.platform === 'linux'
const settings = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
const unit = join(settings, 'systemd/user/pulld-daemon.service')
const secrets = join(settings, 'pulld/daemon.env')
const manager = process.env.PACKAGE_MANAGER ?? 'npm'

/** The workflow shows the last step in one line when a test fails, or when it takes too long. */
let hasFailed = false
function noteStep(step: string) {
  if (!hasFailed)
    writeFileSync(join(process.env.RUNNER_TEMP!, 'service-step.txt'), step)
}

/** Runs a command as a person does, and shows it in the log. It never blocks the stand-ins in this process. */
async function run(command: string): Promise<{ code: number | null, text: string, seconds: number }> {
  noteStep(command)
  const start = Date.now()
  const program = spawn('bash', ['-c', command], { cwd: homedir(), env: { ...process.env, SYSTEMD_PAGER: '' } })
  let text = ''
  for (const stream of [program.stdout, program.stderr])
    stream.on('data', chunk => void (text += String(chunk)))
  const code = await new Promise<number | null>(resolve => program.on('close', resolve))
  const seconds = (Date.now() - start) / 1000
  process.stdout.write(`$ ${command}\n${text.trimEnd()}\n(exit ${code}, ${seconds.toFixed(1)} s)\n\n`)
  return { code, text, seconds }
}

/** Adds a package for the whole user account, and returns nothing before it is there. */
async function add(what: string) {
  const done = await run(manager === 'npm' ? `npm install --global --silent ${what}` : `node "$PNPM_PROGRAM" add --global --ignore-scripts ${what}`)
  expect(done.code).toBe(0)
}
const built = () => join(process.env.RUNNER_TEMP!, readdirSync(process.env.RUNNER_TEMP!).find(name => /^pulldemon-.*\.tgz$/.test(name))!)

/** The version of the program that systemd runs now. Undefined while there is none. */
function readRunningVersion(): string | undefined {
  const pid = execFileSync('systemctl', ['--user', 'show', 'pulld-daemon.service', '--property=MainPID', '--value'], { encoding: 'utf8' }).trim()
  if (pid === '0')
    return undefined
  const program = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').find(part => part.endsWith('pulld.mjs'))
  return program && (JSON.parse(readFileSync(join(dirname(dirname(realpathSync(program))), 'package.json'), 'utf8')) as { version: string }).version
}

/** A stand-in for Ollama. */
async function startModel(): Promise<string> {
  const review = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'It read the change.', comments: [], findings: [], worth: 3, value: 50, visionFit: 'Aligned', scopeFit: 'Focused' }] })}\n\`\`\``
  const server = createServer((request, response) => void request.resume().on('end', () => {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.url?.includes('chat')
      ? { id: 'x', object: 'chat.completion', model: 'made-up', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: review } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
      : { object: 'list', data: [{ id: 'made-up', object: 'model' }] }))
  }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`
}

describe.runIf(enabled)(`the background service with ${manager}`, () => {
  let relay: Awaited<ReturnType<typeof startFakeRelay>>

  beforeEach(async () => {
    relay = await startFakeRelay()
    // Ubuntu 24.04 and later need its own rule for Bubblewrap. These are the lines of our guide.
    if (spawnSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status !== 0) {
      const guide = await readFile(new URL('../docs/limits-and-failures.md', import.meta.url), 'utf8')
      await run(/### Ubuntu 24\.04 blocks the sandbox[\s\S]*?```bash\n([\s\S]*?)```/.exec(guide)![1]!)
    }
    await mkdir(join(settings, 'pulld'), { recursive: true })
    await writeFile(secrets, `PULLD_RELAY_URL=${relay.url}\nPULLD_DAEMON_TOKEN=made-up-token-0123456789-0123456789\nPULLD_HTTP_BASE_URL=${await startModel()}\nPULLD_HTTP_MODEL=made-up\nOPENAI_API_KEY=sk-made-up\n`, { mode: 0o600 })
    await writeFile(join(homedir(), 'made-by-the-person'), '')
    await writeFile(join(homedir(), '.local/bin/codex'), fakeCodex(12, `ran in a sandbox: $([ -e ${homedir()}/made-by-the-person ] && echo no || echo yes)`), { mode: 0o755 })
  }, 60_000)

  afterEach(async ({ task }) => {
    hasFailed ||= task.result?.state === 'fail'
    await run('pulldemon service logs --lines 20')
    await run('pulldemon service uninstall')
    relay.close()
  }, 60_000)

  const lastEvent = (type: string) => relay.frames.map(frame => frame.event).filter(event => event?.type === type).at(-1)
  const waitForEvent = (type: string, timeout = 60_000) => {
    noteStep(`the daemon sends ${type}`)
    return vi.waitFor(() => expect(lastEvent(type)).toBeDefined(), timeout)
  }

  it('starts, works, and keeps a job that runs during a restart', async () => {
    await add(built())
    await run(`pulldemon init --mode laptop --force --relay ${relay.url}`)
    const installed = await run('pulldemon service install')
    expect(installed.text).toContain('The service is running.')
    expect(installed.code).toBe(0)
    await relay.waitForConnection(0)

    relay.send(reviewJob('review-1', relay))
    await waitForEvent('job.completed')
    expect(relay.frames.map(frame => frame.event?.proposal?.body)).toContain('It read the change.')
    expect(lastEvent('job.completed')).toMatchObject({ status: 'succeeded' })

    relay.frames.forEach(frame => delete frame.event)
    relay.send(repairJob('repair-1'))
    await waitForEvent('job.claimed')
    await wait(1000)
    // Each folder in the shared /tmp is closed to other people.
    expect((await run('find /tmp -maxdepth 1 -name "pulld-*" -user "$USER" -printf "%m\\n" | sort -u')).text.trim()).toBe('700')
    const before = relay.connections()
    const restarted = await run('pulldemon service restart')
    expect(restarted).toMatchObject({ code: 0, text: expect.stringContaining('A job is still running. The service finishes it first') })
    const start = Date.now()
    await waitForEvent('job.completed')
    expect(relay.frames.map(frame => frame.event?.proposal?.body)).toContain('ran in a sandbox: yes')
    expect(lastEvent('job.completed')).toMatchObject({ status: 'succeeded' })
    await relay.waitForConnection(before)
    // The job needs 12 seconds in all. The service must not wait much longer.
    expect(Date.now() - start).toBeLessThan(15_000)
    expect((await run('find /tmp -maxdepth 1 -name "pulld-job-*" | wc -l')).text.trim()).toBe('0')

    // The person removes the service, and the job that runs still gets its time.
    relay.frames.forEach(frame => delete frame.event)
    relay.send(repairJob('repair-2'))
    await waitForEvent('job.claimed')
    expect((await run('pulldemon service uninstall')).text).toContain('A job is still running. The service finishes it first')
    expect((await run('systemctl --user show pulld-daemon.service -p KillMode -p TimeoutStopUSec')).text).toBe('TimeoutStopUSec=10min 30s\nKillMode=mixed\n')
    // The person changes their mind at once.
    const beforeInstall = relay.connections()
    expect(await run('pulldemon service install')).toMatchObject({ code: 0, text: expect.stringContaining('A job is still running. The service finishes it first') })
    await waitForEvent('job.completed')
    expect(lastEvent('job.completed')).toMatchObject({ status: 'succeeded' })
    await relay.waitForConnection(beforeInstall)

    // A relay that is gone must not hold the service.
    relay.onClose = 'stay silent'
    const again = await run('pulldemon service restart')
    expect(again.text).toContain('The service is running.')
    expect(again.seconds).toBeLessThan(15)
  }, 240_000)

  it('says so when the service does not stay up', async () => {
    await add(built())
    await writeFile(secrets, `PULLD_RELAY_URL=${relay.url}\n`, { mode: 0o600 })
    await run(`pulldemon init --mode laptop --force --relay ${relay.url}`)
    const installed = await run('pulldemon service install')
    expect(installed).toMatchObject({ code: 1, text: expect.stringMatching(/The service did not stay up\. Its last words were:\n\n[\s\S]*token[\s\S]*pulldemon service logs\n/i) })
    expect(installed.text).not.toMatch(/Installed|SIGTERM/)

    // The person tries again a few times, and then finds the token. systemd must not hold the tries against them.
    for (const _ of [1, 2, 3])
      expect((await run('pulldemon service restart')).code).toBe(1)
    await writeFile(secrets, `PULLD_RELAY_URL=${relay.url}\nPULLD_DAEMON_TOKEN=made-up-token-0123456789-0123456789\nOPENAI_API_KEY=sk-made-up\n`, { mode: 0o600 })
    expect(await run('pulldemon service install --force')).toMatchObject({ code: 0, text: expect.stringContaining('The service is running.') })
  }, 120_000)

  it('follows an update from the published version with one command', async () => {
    await add('pulldemon@latest')
    const published = /\d+\.\d+\.\d\S*/.exec((await run('pulldemon version')).text)![0]
    await run(`pulldemon init --mode laptop --force --relay ${relay.url}`)
    await run('pulldemon service install')
    // The services of version 0.28.1 and older do not start on Ubuntu 24.04 and later, because of this line.
    if ((await readFile(unit, 'utf8')).includes('PrivateTmp=yes')) {
      await writeFile(unit, (await readFile(unit, 'utf8')).replace('PrivateTmp=yes\n', ''))
      await run('systemctl --user daemon-reload; systemctl --user restart pulld-daemon.service')
    }
    await relay.waitForConnection(0)
    expect(readRunningVersion()).toBe(published)

    // A repair of the old version runs during the whole update.
    relay.send(repairJob('repair-1'))
    await waitForEvent('job.claimed')
    await add(built())
    const before = relay.connections()
    const forced = await run('pulldemon service install --force')
    expect(forced).toMatchObject({ code: 0, text: expect.stringContaining('A job is still running. The service finishes it first') })
    await waitForEvent('job.completed')
    expect(lastEvent('job.completed')).toMatchObject({ status: 'succeeded' })
    await relay.waitForConnection(before)
    expect(readRunningVersion()).toBe('99.0.0-test')
  }, 240_000)
})
