import type { Server } from 'node:http'
import type { CliDeps } from '../src/cli.ts'
import type { AgentDriver } from '../src/drivers/types.ts'
import type { OnboardExecOptions } from '../src/onboard.ts'
import type { TaskFailure } from '../src/types.ts'
import type { FakeGitHub } from './fixtures/fake-github.ts'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseCliArguments } from '../src/cli-arguments.ts'
import { runCli } from '../src/cli.ts'
import { err, ok } from '../src/types.ts'
import { parseWatchArguments } from '../src/watch/arguments.ts'
import { runProgram } from '../src/watch/setup.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

let github: FakeGitHub
let reviews: number
let failure: TaskFailure | undefined
const running: { stop: () => Promise<number> }[] = []

/** GitHub reports the last push as an hour old, so the quiet wait is over. */
async function pushedAnHourAgo(author: { id: number, login: string, type: string } = { id: 1, login: 'octo', type: 'User' }) {
  Object.assign(github.state.api['repos/acme/app/pulls/7'] as object, { updated_at: new Date(Date.now() - 3_600_000).toISOString(), html_url: 'https://github.com/acme/app/pull/7', user: author })
  github.state.api.user = { id: 1 }
  await github.save()
}

beforeEach(async () => {
  github = await fakeGitHub({ 'src/a.ts': 'export const a = 1\n' }, { 'src/a.ts': 'export const a = 2\n', 'test/a.test.ts': 'export {}\n' })
  reviews = 0
  failure = undefined
  await pushedAnHourAgo()
})
afterEach(async () => {
  for (const session of running.splice(0))
    await session.stop()
  await github.remove()
})

const driver: AgentDriver = {
  id: 'claude',
  probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Fixture' }),
  run: async ({ job }) => {
    reviews++
    if (failure)
      return err(failure)
    return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: job.repo.prNumber!, event: 'APPROVE', body: 'Checked the value.', comments: [], worth: 4, value: 80, visionFit: 'Aligned', scopeFit: 'Focused', findings: [] }] })
  },
  resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
}

function cli(args: string[], signal?: AbortSignal, { useRealPrograms, ...deps }: CliDeps & { useRealPrograms?: boolean } = {}) {
  const output = { out: '', err: '' }
  const code = runCli(args, {
    cwd: github.root,
    env: { ...github.env, USER: 'ana', XDG_STATE_HOME: join(github.root, 'state') },
    platform: 'linux',
    probeSandbox: () => true,
    ...(useRealPrograms ? {} : { drivers: [driver] }),
    ...(signal ? { signal } : {}),
    ...deps,
    stdout: (text) => { output.out += text },
    stderr: (text) => { output.err += text },
  })
  return { output, code }
}

function watch(...args: string[]) {
  const controller = new AbortController()
  const session = cli(['watch', ...args], controller.signal)
  const stop = async () => {
    controller.abort()
    return session.code
  }
  running.push({ stop })
  return { ...session, stop }
}

const eventually = (check: () => unknown) => vi.waitFor(async () => expect(await check()).toBeTruthy(), { timeout: 10_000, interval: 20 })

describe('pulldemon watch', () => {
  it('reviews your open pull request and posts one comment', async () => {
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('issuecomment'))
    expect(session.output.out).toContain('Watching acme/app for your pull requests.')
    expect(session.output.out).toMatch(/\d\d:\d\d {2}GitHub answers\. You have 1 open pull request here\.\n/)
    expect(session.output.out).toMatch(/acme\/app #7 {2}Found commit [0-9a-f]{7}\. Its review is in line\.\n/)
    expect(session.output.out).toMatch(/acme\/app #7 {2}Reviewing [0-9a-f]{7}\.\n/)
    expect(session.output.out).toMatch(/acme\/app #7 {2}No problems found\. https:\/\/github\.com\/acme\/app\/pull\/7#issuecomment-/)
    expect(await github.comments()).toHaveLength(1)

    const { output, code } = cli(['status'])
    expect(await code).toBe(0)
    expect(output.out).toMatch(/^Watching acme\/app\. Last check: just now\.\n\n {2}acme\/app #7 {2}feat: change\n {4}No problems found, just now\.\n\nReviews today: 1 of 20\. Finished in total: 1\.\nAutomatic reviews use Claude, .*\n$/)

    expect(await session.stop()).toBe(0)
    expect(session.output.out).toContain('Stopped. New commits wait until you start Pulldemon again.')
    const off = cli(['status'])
    expect(await off.code).toBe(0)
    expect(off.output.out).toContain('Pulldemon is not running on this machine. New commits wait.')
  })

  it('catches up after a restart, with the same settings and the same comment', async () => {
    const first = watch('acme/app', '--daily-limit', '5')
    await eventually(() => first.output.out.includes('issuecomment'))
    await first.stop()

    await github.openPullRequest(await github.commit({ 'src/a.ts': 'export const a = 3\n' }, 'feat: next'))
    github.git(github.author, 'push', '-q', github.server, 'feature')
    github.state.comments = await github.comments()
    await pushedAnHourAgo()

    const second = watch()
    await eventually(() => second.output.out.includes('issuecomment'))
    expect(second.output.out).toContain('At most 5 reviews a day.')
    expect(reviews).toBe(2)
    const comments = await github.comments()
    expect(comments).toHaveLength(1)
    await second.stop()

    const third = watch()
    await eventually(() => third.output.out.includes('GitHub answers.'))
    await third.stop()
    expect(reviews).toBe(2)
  })

  it('posts nothing at a plan limit, and says until when it waits', async () => {
    failure = { _tag: 'Capacity', message: 'Claude reached its usage limit. Retry after capacity returns.', retryAt: new Date(Date.now() + 3_600_000).toISOString() }
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('Reviews go on at'))
    expect(await github.comments()).toHaveLength(0)
    const { output, code } = cli(['status'])
    await code
    expect(output.out).toMatch(/Paused until (?:\d+ \w+ at )?\d\d:\d\d\. Claude reached its usage limit\.\n/)
    expect(output.out).toMatch(/ {4}Waiting until (?:\d+ \w+ at )?\d\d:\d\d\. Claude reached its usage limit\.\n/)
    expect(output.out).toContain('Reviews today: 0 of 20.')
  })

  it('stops within a second while GitHub hangs', async () => {
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('issuecomment'))
    await session.stop()
    // This `gh` accepts the question and never answers.
    await writeFile(join(github.root, 'bin', 'gh'), '#!/bin/sh\nexec sleep 60\n')
    const hanging = watch()
    await eventually(() => hanging.output.out.includes('Watching'))
    await new Promise(resolve => setTimeout(resolve, 300))
    const start = Date.now()
    expect(await hanging.stop()).toBe(0)
    expect(Date.now() - start).toBeLessThan(1000)
  })

  it('leaves the pull request of another person alone', async () => {
    await pushedAnHourAgo({ id: 2, login: 'ben', type: 'User' })
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('no open pull requests'))
    await session.stop()
    expect(reviews).toBe(0)
    expect(await github.comments()).toHaveLength(0)
  })

  it('refuses a second watcher on the same machine', async () => {
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('GitHub answers.'))
    const second = cli(['watch', 'acme/app'])
    expect(await second.code).toBe(1)
    expect(second.output.err).toBe('Pulldemon already watches on this machine. See it with: npx pulldemon status\n')
  })

  it('starts again with a clear note when the saved progress is damaged', async () => {
    const first = watch('acme/app')
    await eventually(() => first.output.out.includes('issuecomment'))
    await first.stop()
    const path = join(github.root, 'state', 'pulld', 'watch.json')
    await writeFile(path, '{"version":')
    const second = watch()
    await eventually(() => second.output.out.includes('GitHub answers.'))
    expect(second.output.out).toContain(`The saved progress was damaged, so Pulldemon starts again. The old file is ${path}.damaged`)
    expect(await readFile(`${path}.damaged`, 'utf8')).toBe('{"version":')
  })

  it('refuses at setup when no AI is ready, and waits with the reason on a later start', async () => {
    const notReady: AgentDriver = { ...driver, probe: async () => ({ kind: 'claude', id: 'claude', ready: false, detail: 'Claude Code is not signed in.' }) }
    const setup = cli(['watch', 'acme/app'], undefined, { drivers: [notReady] })
    expect(await setup.code).toBe(1)
    // A person at a terminal gets the exact steps, on lines of their own.
    expect(setup.output.err).toMatch(/^Can't watch yet\. [^\n]+\n\n[^\n]+:\n\n? {2}/)
    const status = cli(['status'])
    expect(await status.code).toBe(1)

    const first = watch('acme/app')
    await eventually(() => first.output.out.includes('GitHub answers.'))
    await first.stop()
    const controller = new AbortController()
    const later = cli(['watch'], controller.signal, { drivers: [notReady] })
    running.push({ stop: async () => {
      controller.abort()
      return later.code
    } })
    await eventually(() => later.output.out.includes('GitHub answers.'))
    expect(later.output.out).toContain('Pulldemon checks again before each review.')
  })

  it('wakes immediately on gh event listen pushes without waiting for the 60s poll', async () => {
    const streamFile = join(github.root, 'events.jsonl')
    github.state.eventStreamFile = streamFile
    await github.save()

    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('issuecomment'))
    expect(reviews).toBe(1)

    // Land a new commit while the watcher is resting inside its 60-second poll window, then emit a push event.
    await github.openPullRequest(await github.commit({ 'src/a.ts': 'export const a = 42\n' }, 'feat: second'))
    github.git(github.author, 'push', '-q', github.server, 'feature')
    github.state.comments = await github.comments()
    await pushedAnHourAgo()
    await writeFile(streamFile, `${JSON.stringify({
      id: 'evt-watch-1',
      type: 'com.github.pull_request.head.changed.v1',
      data: { api_url: 'https://api.github.com/repos/acme/app/pulls/7' },
    })}\n`)

    await eventually(() => reviews === 2)
    await session.stop()
  })

  it('asks for a repo when it knows none', async () => {
    const { output, code } = cli(['watch'])
    expect(await code).toBe(1)
    expect(output.err).toBe('Name the repos to watch, for example: npx pulldemon watch owner/repo\n')
  })
})

describe('the trial end', () => {
  it('stops after the last day, prints how to go on, and starts nothing', async () => {
    const day = new Date(Date.now() - 86_400_000)
    const until = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
    await mkdir(join(github.root, 'pulld'), { recursive: true })
    await writeFile(join(github.root, 'pulld', 'watch.json'), JSON.stringify({ repositories: ['acme/app'], dailyLimit: 5, until }))
    const ended = cli(['watch'])
    expect(await ended.code).toBe(0)
    expect(ended.output.out).toMatch(/^The trial ended on \d+ \w+ \d{4}, so reviews have stopped\. To review each push again, run:\n {2}npx pulldemon watch acme\/app\n$/)
    expect(reviews).toBe(0)

    const status = cli(['status'])
    expect(await status.code).toBe(0)
    expect(status.output.out).toContain('The trial ended on')

    // The printed command names the repo, so it also drops the end date.
    const again = watch('acme/app')
    await eventually(() => again.output.out.includes('issuecomment'))
    expect(again.output.out).not.toContain('trial')
  })

  it('shows the last day from the start', async () => {
    const session = watch('acme/app', '--until', '2099-03-15')
    await eventually(() => session.output.out.includes('GitHub answers.'))
    expect(session.output.out).toContain('The trial ends after 15 March 2099.\n')
    const status = cli(['status'])
    await status.code
    expect(status.output.out).toContain('The trial ends after 15 March 2099.')
  })
})

describe('pulldemon watch in the background', () => {
  const watchService = { nodeBin: '/usr/bin/node', pulldemonBin: '/usr/lib/node_modules/pulldemon/bin/pulld.mjs', uid: 1000 }
  const unit = () => join(github.root, 'systemd/user/pulldemon-watch.service')
  let ran: string[]

  /** The service manager of this machine is never called. "restart" starts a watcher inside the test. */
  function install(args: string[] = [], options: { starts?: boolean, deps?: CliDeps } = {}) {
    ran = []
    return cli(['watch', ...args], undefined, {
      watchService,
      exec: async (command, argv, execOptions) => {
        if (command === 'gh')
          return runProgram(command, argv, execOptions)
        ran.push([command, ...argv].join(' '))
        if (argv.includes('restart') && options.starts !== false)
          watch()
        return { exitCode: 0, stdout: command === 'loginctl' ? 'Linger=no\n' : '', stderr: '' }
      },
      ...options.deps,
    })
  }

  it('says that it runs only after the running watcher answered', async () => {
    const { output, code } = install(['acme/app', '--install'])
    expect(await code).toBe(0)
    expect(output.out).toBe(`Pulldemon now watches acme/app in the background. It starts again when you log in.
Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.

  See what it does:  pulldemon status
  Stop it for good:  pulldemon watch --uninstall

Reviews stop when you log out of this machine. To keep them on, run:
  loginctl enable-linger ana
`)
    await eventually(async () => (await github.comments()).length === 1)
    const gone = install(['--uninstall'])
    expect(await gone.code).toBe(0)
    expect(gone.output.out).toBe('Pulldemon no longer runs in the background. Your settings and past results stay on this machine.\n')
    await expect(readFile(unit(), 'utf8')).rejects.toThrow('ENOENT')
  })

  it('never claims success when the service does not start', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { output, code } = install(['acme/app', '--install'], { starts: false })
    await eventually(() => ran.includes('loginctl show-user ana --property=Linger') || ran.length >= 4)
    vi.setSystemTime(Date.now() + 60_000)
    expect(await code).toBe(1)
    vi.useRealTimers()
    expect(output.err).toBe('The background service is installed, but it did not start.\n\nSee why:\n  journalctl --user -u pulldemon-watch.service -n 50\n')

    const { output: status, code: statusCode } = cli(['status'])
    expect(await statusCode).toBe(0)
    expect(status.out).toMatch(/^Pulldemon is not running on this machine\. New commits wait\.\n\nStart it:\n {2}pulldemon watch --install\n/)
  })

  it('installs nothing for a repo that GitHub does not show', async () => {
    const { output, code } = install(['acme/typo', '--install'])
    expect(await code).toBe(1)
    expect(output.err).toMatch(/^Not installed\. GitHub/)
    expect(ran).toEqual([])
  })

  it('installs nothing when reviews work in this terminal only', async () => {
    const needsKey: AgentDriver = { ...driver, probe: async () => ({ kind: 'claude', id: 'claude', ready: false, detail: 'No login.' }) }
    const { output, code } = install(['acme/app', '--install'], { deps: { drivers: [needsKey] } })
    expect(await code).toBe(1)
    expect(output.err).toMatch(/^Not installed\. /)
    expect(ran).toEqual([])
  })

  it('refuses while a terminal already watches', async () => {
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('GitHub answers.'))
    const { output, code } = install(['--install'])
    expect(await code).toBe(1)
    expect(output.err).toBe('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.\n')
  })

  it('refuses reinstall when an existing unit file is present but a foreground watcher still owns the socket', async () => {
    const session = watch('acme/app')
    await eventually(() => session.output.out.includes('GitHub answers.'))
    await mkdir(join(github.root, 'systemd/user'), { recursive: true })
    await writeFile(unit(), '[Unit]\nDescription=old\n')

    vi.useFakeTimers({ toFake: ['Date'] })
    const { output, code } = install(['acme/app', '--install'], { starts: false })
    await eventually(() => ran.includes('loginctl show-user ana --property=Linger') || ran.length >= 4)
    vi.setSystemTime(Date.now() + 60_000)
    expect(await code).toBe(1)
    vi.useRealTimers()
    expect(output.err).toBe('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.\n')
  })

  it('refuses when the socket PID does not match the PID started by the service manager', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { output, code } = install(['acme/app', '--install'], {
      deps: {
        exec: async (command, argv, execOptions) => {
          if (command === 'gh')
            return runProgram(command, argv, execOptions)
          ran.push([command, ...argv].join(' '))
          if (argv.includes('restart'))
            watch()
          if (argv.includes('show'))
            return { exitCode: 0, stdout: `${process.pid + 999}\n`, stderr: '' }
          return { exitCode: 0, stdout: command === 'loginctl' ? 'Linger=no\n' : '', stderr: '' }
        },
      },
    })
    await eventually(() => ran.some(line => line.includes('systemctl --user show')))
    vi.setSystemTime(Date.now() + 60_000)
    expect(await code).toBe(1)
    vi.useRealTimers()
    expect(output.err).toBe('Pulldemon already watches in another terminal. Stop it there with Ctrl+C, then try again.\n')
  })

  it('preserves previous watch settings when service installation fails', async () => {
    const settingsPath = join(github.root, 'pulld/watch.json')
    await mkdir(join(github.root, 'pulld'), { recursive: true })
    const previous = JSON.stringify({ repositories: ['acme/app'], dailyLimit: 5 }, null, 2)
    await writeFile(settingsPath, previous)

    const { code } = install(['acme/app', '--daily-limit', '12', '--install'], {
      deps: {
        exec: async (command, argv, execOptions) => {
          if (command === 'gh')
            return runProgram(command, argv, execOptions)
          if (argv.includes('restart'))
            return { exitCode: 1, stdout: '', stderr: 'Failed to start unit' }
          return { exitCode: 0, stdout: '', stderr: '' }
        },
      },
    })
    expect(await code).toBe(1)
    expect(await readFile(settingsPath, 'utf8')).toBe(previous)
  })

  it('checks repository access in the stripped service environment without terminal-only GH_TOKEN', async () => {
    const binDir = join(github.root, 'stripped-gh-bin')
    await mkdir(binDir, { recursive: true })
    await writeFile(join(binDir, 'gh'), `#!/bin/sh
if [ -n "$GH_TOKEN" ]; then
  printf 'HTTP/2.0 200 OK\\r\\nDate: Thu, 24 Dec 2026 12:00:00 GMT\\r\\n\\r\\n[]'
  exit 0
fi
printf 'HTTP/2.0 401 Unauthorized\\r\\n\\r\\n'
printf 'Run gh auth login\\n' >&2
exit 1
`, { mode: 0o755 })

    const { output, code } = cli(['watch', 'acme/app', '--install'], undefined, {
      watchService,
      env: { ...github.env, PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`, USER: 'ana', XDG_STATE_HOME: join(github.root, 'state'), GH_TOKEN: 'terminal-only-secret' },
    })
    expect(await code).toBe(1)
    expect(output.err).toContain('Not installed.')
    expect(output.err).toContain('gh auth login')
  })

  it('shows the whole plan on a dry run, and changes nothing', async () => {
    const { output, code } = install(['acme/app', '--install', '--dry-run'])
    expect(await code).toBe(0)
    expect(output.out).toContain('Nothing changed. This is what --install would do.')
    expect(output.out).toContain('ExecStart=/usr/bin/node /usr/lib/node_modules/pulldemon/bin/pulld.mjs watch')
    expect(ran).toEqual([])
    await expect(readFile(unit(), 'utf8')).rejects.toThrow('ENOENT')
  })
})

describe('pulldemon watch with a key of your own', () => {
  const SECRET = 'sk-proj-this-must-never-be-printed'
  const keyFile = () => join(github.root, 'pulld', 'watch.env')
  let model: Server
  let sentKeys: (string | undefined)[]

  beforeEach(async () => {
    sentKeys = []
    const answer = '```pulld-proposals\n{"proposals":[{"type":"post_review","prNumber":7,"event":"COMMENT","body":"Checked.","worth":3,"value":60,"visionFit":"Aligned","scopeFit":"Focused","findings":[]}]}\n```'
    model = createServer((request, response) => {
      request.resume().on('end', () => {
        sentKeys.push(request.headers.authorization)
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify(request.url!.includes('completions') ? { choices: [{ message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] } : { data: [{ id: 'qwen3' }] }))
      })
    })
    await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
    await mkdir(join(github.root, 'pulld'), { recursive: true })
    await writeFile(join(github.root, 'pulld', 'profile.yaml'), 'defaultAgent: http\n')
  })
  afterEach(() => {
    model.closeAllConnections()
    model.close()
  })
  const address = () => `http://127.0.0.1:${(model.address() as { port: number }).port}`

  /** Runs with the real AI programs of Pulldemon. The service manager is never called. */
  function run(args: string[], terminal: NodeJS.ProcessEnv = {}, signal?: AbortSignal) {
    const session = cli(['watch', ...args], signal, {
      useRealPrograms: true,
      env: { ...github.env, PATH: process.env.PATH, XDG_STATE_HOME: join(github.root, 'state'), ...terminal },
      watchService: { nodeBin: '/usr/bin/node', pulldemonBin: '/usr/lib/node_modules/pulldemon/bin/pulld.mjs', uid: 1000 },
      ...(args.includes('--install')
        ? {
            exec: async (command: string, argv: readonly string[], options?: OnboardExecOptions) => {
              if (command === 'gh')
                return runProgram(command, argv, options)
              if (argv.includes('restart')) {
                const controller = new AbortController()
                // The service starts with none of the settings of the terminal.
                const service = run([], {}, controller.signal)
                running.push({ stop: async () => {
                  controller.abort()
                  return service.code
                } })
              }
              return { exitCode: 0, stdout: '', stderr: '' }
            },
          }
        : {}),
    })
    return session
  }

  it('names the file and the exact lines, then works from that file alone', async () => {
    const terminal = { PULLD_HTTP_BASE_URL: address(), PULLD_HTTP_MODEL: 'qwen3', PULLD_HTTP_API_KEY: SECRET }
    const refused = run(['acme/app', '--install'], terminal)
    expect(await refused.code).toBe(1)
    expect(refused.output.err).toBe(`Not installed yet. Your key works in this terminal, but a background service can't see it.

Open this file in your editor. Only you can read it:
  ${keyFile()}

Add these lines, with your own value after each empty = sign:
  PULLD_HTTP_BASE_URL=${address()}
  PULLD_HTTP_API_KEY=
  PULLD_HTTP_MODEL=qwen3

Then run the same command again. Pulldemon never prints a value from this file, and never saves one anywhere else.
`)
    expect((await stat(keyFile())).mode & 0o777).toBe(0o600)
    expect(existsSync(join(github.root, 'systemd'))).toBe(false)

    await writeFile(keyFile(), `PULLD_HTTP_BASE_URL=${address()}\nPULLD_HTTP_API_KEY=${SECRET}\nPULLD_HTTP_MODEL=qwen3\n`)
    sentKeys = []
    const installed = run(['acme/app', '--install'])
    expect(await installed.code).toBe(0)
    await eventually(async () => (await github.comments()).length === 1)
    expect(sentKeys.length).toBeGreaterThan(1)
    expect(new Set(sentKeys)).toEqual(new Set([`Bearer ${SECRET}`]))

    // The key is in the file of the person, and nowhere else.
    const files = (await readdir(github.root, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    const texts = await Promise.all(files.map(path => readFile(path, 'utf8')))
    expect(files.filter((_, index) => texts[index]!.includes(SECRET))).toEqual([keyFile()])
    expect(installed.output.out + installed.output.err + refused.output.err).not.toContain(SECRET)
  })

  it('refuses a key file that others can open, and shows the reason in status', async () => {
    await writeFile(keyFile(), `PULLD_HTTP_BASE_URL=${address()}\nPULLD_HTTP_API_KEY=${SECRET}\nPULLD_HTTP_MODEL=qwen3\n`)
    await chmod(keyFile(), 0o644)
    const setup = run(['acme/app', '--install'])
    expect(await setup.code).toBe(1)
    expect(setup.output.err).toBe(`Not installed. Other users on this machine can open ${keyFile()}, so Pulldemon does not use it. Run chmod 600 ${keyFile()}. If someone else uses this machine, make a new key too.\n`)

    // The file can also open up later. Then the running service has nobody to tell, so status must say it.
    await writeFile(join(github.root, 'pulld', 'watch.json'), '{"repositories":["acme/app"],"dailyLimit":20}')
    const controller = new AbortController()
    const service = run([], {}, controller.signal)
    running.push({ stop: async () => {
      controller.abort()
      return service.code
    } })
    await eventually(() => service.output.out.includes('GitHub answers.'))
    const status = cli(['status'])
    expect(await status.code).toBe(0)
    expect(status.output.out).toContain('so Pulldemon does not use it. Run chmod 600')
    expect(await github.comments()).toHaveLength(0)
    expect(sentKeys).toEqual([])
  })
})

describe('the arguments of watch', () => {
  it('keeps the meaning of watch <job-id>', () => {
    const job = ['job-1a2b', '--after-seq', '4', '--relay', 'https://relay.example.dev']
    expect(parseWatchArguments(job)).toBeUndefined()
    expect(parseCliArguments(['watch', ...job])).toEqual(ok({ _tag: 'Watch', jobId: 'job-1a2b', afterSeq: 4, relayUrl: 'https://relay.example.dev', json: false }))
    expect(parseWatchArguments(['--relay', 'https://relay.example.dev'])).toBeUndefined()
    expect(parseWatchArguments(['--help'])).toBeUndefined()
  })

  it('reads repos, also from an address, and removes doubles', () => {
    expect(parseWatchArguments(['acme/app', 'https://github.com/acme/web.git', 'Acme/App', '--daily-limit', '10']))
      .toEqual(ok({ repositories: ['Acme/App', 'acme/web'], dailyLimit: 10, json: false, action: 'run', dryRun: false }))
    expect(parseWatchArguments([])).toEqual(ok({ repositories: [], json: false, action: 'run', dryRun: false }))
  })

  it.each([
    [['acme/app', 'web'], '"web" is not a repo name. Write it as owner/repo.'],
    [['acme/app/x'], '"acme/app/x" is not a repo name. Write it as owner/repo.'],
    [['acme/app', '--daily-limit', '0'], '--daily-limit must be an integer between 1 and 500.'],
    [['acme/app', '--until', 'soon'], '--until needs a day, for example: --until 2027-03-15'],
    [['job-1', '--daily-limit', '3'], '--daily-limit works only when you watch repos, for example: pulldemon watch owner/repo'],
    [['job-1', '--install'], '--install works only when you watch repos, for example: pulldemon watch owner/repo'],
    [['acme/app', '--dry-run'], '--dry-run works with --install only.'],
    [['--install', '--uninstall'], 'Choose --install or --uninstall.'],
    [Array.from({ length: 21 }, (_, index) => `acme/app-${index}`), 'Pulldemon can watch 20 repos at most.'],
  ])('explains a mistake: %s', (args, message) => {
    expect(parseWatchArguments(args)).toMatchObject({ _tag: 'Err', error: { message } })
  })
})
