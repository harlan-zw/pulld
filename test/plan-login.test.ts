import type { AgentDriver } from '../src/drivers/types.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { runDoctor, runLocalReview } from '../src/index.ts'
import { ownEditsAccess, probeLocalReview } from '../src/local-readiness.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'

const canRunBwrap = spawnSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const proposal = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'saw FILES', comments: [], findings: [] }
const modelAnswer = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [proposal] })}\n\`\`\``
/** What Claude Code's own review prints: its reviewer reads the patch and gives a list, then comes the text for a person. */
const claudeAnswer = [
  { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'look_1', name: 'Read', input: { file_path: '.pulld-diff.patch' } }] } },
  { type: 'user', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_result', tool_use_id: 'look_1', content: 'diff --git a/README.md b/README.md' }] } },
  { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify([{ file: 'README.md', line: 1, summary: 'saw FILES', failure_scenario: 'Open the file.', severity: 'important' }])}\n\`\`\`` }] } },
  { type: 'result', subtype: 'success', is_error: false, result: '1 finding:' },
].map(event => JSON.stringify(event)).join('\n')

/**
 * Stands in for Claude Code. It reports every file that it can see in the home folder,
 * and it saves a new login the way Claude does after a refresh.
 */
const FAKE_CLAUDE = `
login="$HOME/.claude/.credentials.json"
# Version 2.1.292 keeps its lock after this question. A renewal right after it then does nothing.
case "$*" in *' auth status '*) : > "$HOME/locked"; echo '{"loggedIn":true}'; exit 0 ;; esac
if [ "$1" = --help ]; then echo '--forward-subagent-text --include-hook-events'; exit 0; fi
read -r request
# This one renews an old login before the review. It asks no model.
if [ "$request" = /cost ]; then
  : > "$HOME/renewing"
  [ -e "$HOME/slow" ] && sleep 2.5
  [ -e "$HOME/locked" ] || case "$(cat "$login")" in *expired*) echo renewed > "$login" ;; esac
  exit 0
fi
case "$(cat "$login")" in
  *expired*) echo 'OAuth token has expired (401)' >&2; exit 1 ;;
  *refuse*) echo ' tried' >> "$login"; echo 'OAuth token has expired (401)' >&2; exit 1 ;;
  *stale*) echo fresh > "$login"; echo 'OAuth token has expired (401)' >&2; exit 1 ;;
  *race*) echo working > "$login"; sleep 1 ;;
esac
files=$(cd "$HOME" && find . -type f | sort | tr '\\n' ' ')
echo refreshed > "$login"
cat <<'ANSWER' | sed "s|FILES|$files|"
${claudeAnswer}
ANSWER
`

type Install = 'native' | 'npm' | 'nvm' | 'fnm'

/** A home folder with a signed-in Claude Code, private files beside the login, and a checkout with edits. */
async function signedIn(options: { install?: Install, login?: string | null, mode?: number, prefix?: string } = {}) {
  const home = await mkdtemp(join(tmpdir(), options.prefix ?? 'pulld-plan-login-'))
  dirs.push(home)
  const put = async (path: string, content: string, mode = 0o600) => {
    await mkdir(dirname(join(home, path)), { recursive: true })
    await writeFile(join(home, path), content, { mode })
  }
  const login = join(home, '.claude/.credentials.json')
  if (options.login !== null)
    await put('.claude/.credentials.json', options.login ?? 'fake login', options.mode)
  await put('.claude/settings.json', '{}')
  await put('.claude/projects/app/transcript.jsonl', 'private transcript')
  await put('.claude.json', '{}')
  await put('.ssh/id_ed25519', 'private key')

  const { bin, program } = {
    native: { bin: '.local/bin', program: '.local/share/claude/versions/2.1.0' },
    npm: { bin: 'npm/bin', program: 'npm/lib/node_modules/@anthropic-ai/claude-code/bin/claude' },
    nvm: { bin: '.nvm/versions/node/v24/bin', program: '.nvm/versions/node/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude' },
    fnm: { bin: 'fnm/v24/bin', program: 'fnm/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude' },
  }[options.install ?? 'native']
  if (program.includes('node_modules')) {
    // An npm package needs the files beside its program too.
    await put(join(dirname(program), '../code.sh'), FAKE_CLAUDE)
    await put(program, '#!/bin/sh\n. "$(dirname "$(readlink -f "$0")")/../code.sh"\n', 0o755)
  }
  else {
    await put(program, `#!/bin/sh\n${FAKE_CLAUDE}`, 0o755)
  }
  await mkdir(join(home, bin), { recursive: true })
  await symlink(relative(join(home, bin), join(home, program)), join(home, bin, 'claude'))

  // fnm puts a link to the whole Node.js folder on PATH.
  if (options.install === 'fnm')
    await symlink('fnm/v24', join(home, 'current'))
  const pathFolder = join(home, options.install === 'fnm' ? 'current/bin' : bin)

  const cwd = join(home, 'app')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  await mkdir(cwd)
  git('init', '-q', '-b', 'main')
  await writeFile(join(cwd, 'README.md'), 'a\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, 'README.md'), 'b\n')
  const env = { HOME: home, PATH: `${pathFolder}:${dirname(process.execPath)}:/usr/bin:/bin` }
  return { home, login, cwd, env }
}

/** Runs a review and returns every path that the sandbox received. */
async function recordMounts({ cwd, env }: { cwd: string, env: Record<string, string> }) {
  let mounts: string[] = []
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
    run: async (ctx) => {
      const { args } = ctx.sandbox.wrapCommand!('claude', [], env)
      mounts = args.slice(0, args.indexOf('--chdir'))
      return { _tag: 'Ok', value: { finalText: '', proposals: [proposal as never] } }
    },
    resume: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unused' } }),
  }
  const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, drivers: [driver] })
  return { mounts, review }
}

describe('a review on your own Claude login', () => {
  it.skipIf(!canRunBwrap).each<[Install, string[]]>([
    ['native', ['.local/share/claude/versions/2.1.0']],
    ['npm', ['npm/lib/node_modules/@anthropic-ai/claude-code/bin/claude', 'npm/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
    ['nvm', ['.nvm/versions/node/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude', '.nvm/versions/node/v24/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
    ['fnm', ['fnm/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude', 'fnm/v24/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
  ])('works with a %s install, and shows Claude nothing else in your home folder', async (install, program) => {
    const { cwd, env, login } = await signedIn({ install })
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed', backend: 'claude', findings: [{ summary: `saw ${['.claude/.credentials.json', ...program].map(file => `./${file}`).join(' ')}` }] } })
    // Claude refreshes a login while it works. The new one must reach your own file.
    expect(await readFile(login, 'utf8')).toBe('refreshed\n')
  })

  it.skipIf(!canRunBwrap)('says what it waits for when the login takes long to renew', async () => {
    const { cwd, env, home } = await signedIn()
    const linesOf = async () => {
      const lines: string[] = []
      await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, onProgress: line => lines.push(line) })
      return lines.map(line => line.split('.')[0])
    }
    expect(await linesOf()).toEqual(['Reviewing 1 changed file with Claude Code'])
    await writeFile(join(home, 'slow'), '')
    expect(await linesOf()).toEqual(['Checking your Claude login', 'Reviewing 1 changed file with Claude Code'])
  })

  it.skipIf(!canRunBwrap)('renews an old login before anything else asks Claude about it', async () => {
    const { cwd, env, login } = await signedIn({ login: 'expired' })
    expect(await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
    // The review itself saves its own new login.
    expect(await readFile(login, 'utf8')).toBe('refreshed\n')
  })

  it.skipIf(!canRunBwrap)('asks nothing more after a stop during the renewal', async () => {
    const { cwd, env, login, home } = await signedIn({ login: 'expired' })
    await writeFile(join(home, 'slow'), '')
    const stop = new AbortController()
    const review = runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, signal: stop.signal })
    while (!existsSync(join(home, 'renewing')))
      await setTimeout(20)
    stop.abort()
    expect(await review).toMatchObject({ _tag: 'Err' })
    // Behind a proxy of a company, a second Claude Code would use the same old login now.
    expect(existsSync(join(home, 'locked'))).toBe(false)
    await vi.waitFor(async () => expect(await readFile(login, 'utf8')).toBe('renewed\n'), { timeout: 5000 })
  })

  it('renews an old login in doctor too, and says so when it takes long', async () => {
    const { env, login, home } = await signedIn({ login: 'expired' })
    await writeFile(join(home, 'slow'), '')
    const out: string[] = []
    const errors: string[] = []
    await runCli(['doctor'], {
      env,
      cwd: home,
      platform: 'linux',
      checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }),
      stdout: text => out.push(text),
      stderr: text => errors.push(text),
    })
    expect(out.join('')).toContain('Local review will use claude.')
    expect(errors).toEqual(['Checking your Claude login. This can take up to a minute.\n'])
    expect(await readFile(login, 'utf8')).toBe('renewed\n')
  })

  it.skipIf(!canRunBwrap)('tries once more when the login changed during the review', async () => {
    const { cwd, env } = await signedIn({ login: 'stale' })
    expect(await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
  })

  it.skipIf(!canRunBwrap)('warns when Claude on this machine saved another login at the same time', async () => {
    const { cwd, env, login } = await signedIn({ login: 'race' })
    const review = runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })
    while (await readFile(login, 'utf8') !== 'working\n')
      await setTimeout(20)
    await writeFile(`${login}.new`, 'from the host', { mode: 0o600 })
    await rename(`${login}.new`, login)
    expect(await review).toMatchObject({ _tag: 'Ok', value: { warnings: [expect.stringContaining('claude auth login')] } })
    expect(await readFile(login, 'utf8')).toBe('from the host')
  })

  it.skipIf(!canRunBwrap)('stops after two tries, and names the sign-in command', async () => {
    const { cwd, env, login } = await signedIn({ login: 'refuse' })
    expect(await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('\n  claude auth login\n') } })
    expect((await readFile(login, 'utf8')).match(/tried/g)).toHaveLength(2)
  })

  it('mounts the login file alone, and writable', async () => {
    const { cwd, env, login, home } = await signedIn()
    const { mounts } = await recordMounts({ cwd, env })
    const at = mounts.indexOf(login)
    expect(mounts.slice(at - 1, at + 2)).toEqual(['--bind', login, login])
    expect(mounts.filter(arg => arg.startsWith(home)).sort()).toEqual([
      login,
      login,
      ...['.local/bin', '.local/share/claude/versions/2.1.0'].flatMap(path => [join(home, path), join(home, path)]),
    ].sort())
  })

  it('keeps a PATH folder out when your Claude folder is a link into it', async () => {
    const { cwd, env, home, login } = await signedIn()
    await rename(join(home, '.claude'), join(home, '.local/bin/claude-files'))
    await symlink('.local/bin/claude-files', join(home, '.claude'))
    const { mounts, review } = await recordMounts({ cwd, env })
    expect(review._tag).toBe('Ok')
    expect(mounts).not.toContain(join(home, '.local/bin'))
    expect(mounts).toContain(login)
  })

  it('uses the model or key that you set up, unless you name Claude', async () => {
    const { cwd, env, home } = await signedIn()
    const model = { ...env, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:1', PULLD_HTTP_MODEL: 'local' }
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).endsWith('/v1/models')
      ? Response.json({ data: [{ id: 'local' }] })
      : Response.json({ choices: [{ message: { role: 'assistant', content: modelAnswer } }] }))
    expect(await runLocalReview({ baseRef: 'main', cwd, env: model, bwrapAvailable: true })).toMatchObject({ _tag: 'Ok', value: { backend: 'http' } })
    // A review on a local model starts no program that talks to another company.
    expect(existsSync(join(home, 'locked'))).toBe(false)

    await writeFile(join(home, '.local/bin/codex'), '#!/bin/sh\necho codex 1\n', { mode: 0o755 })
    const doctorFor = (vars: NodeJS.ProcessEnv) => runDoctor({ env: vars, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
    const chosen = async (vars: NodeJS.ProcessEnv) => (await doctorFor(vars)).checks.find(check => check.id === 'drivers')?.detail
    expect(await chosen({ ...env, OPENAI_API_KEY: 'test-key' })).toContain('codex')
    expect(await chosen(env)).toContain('claude')
    const { statuses, selection } = await probeLocalReview({ env: model, profile: DEFAULT_DAEMON_PROFILE, sandboxed: true, access: ownEditsAccess(env, 'linux'), platform: 'linux', requested: 'claude' })
    // Nobody asks the providers that this review cannot choose.
    expect(statuses).toMatchObject([{ kind: 'claude', ready: true }])
    expect(selection).toMatchObject({ _tag: 'Ok', value: { id: 'claude' } })
  })

  it.each<[string, (home: string) => Promise<Record<string, string>>, string]>([
    ['local model', async () => ({ PULLD_HTTP_BASE_URL: 'http://127.0.0.1:1', PULLD_HTTP_MODEL: 'local' }), 'a local model'],
    ['Codex key', async (home) => {
      await writeFile(join(home, '.local/bin/codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      return { OPENAI_API_KEY: 'test-key' }
    }, 'Codex'],
  ])('never sends your code to Claude when the %s that you set up is not ready', async (_name, setUp, label) => {
    const { cwd, env, home, login } = await signedIn()
    const driver = label === 'Codex' ? 'codex' : 'http'
    const vars = { ...env, ...await setUp(home) }
    for (const named of [{}, { driver }] as const) {
      const review = await runLocalReview({ baseRef: 'main', cwd, env: vars, bwrapAvailable: true, ...named })
      expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining(`You set up ${label}, but it is not ready.`) } })
      expect(review).toMatchObject({ error: { message: expect.stringMatching(/To use your Claude login instead, run:\n {2}npx pulldemon review.* --driver claude\nYour code then goes to Anthropic, on your own plan\./) } })
    }
    expect(await readFile(login, 'utf8')).toBe('fake login')
  })

  it('says where your code goes when you name a model that you did not set up', async () => {
    const { cwd, env } = await signedIn()
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, driver: 'http' })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/You did not set up a local model\..*Your code then goes to Anthropic, on your own plan\./s) } })
  })

  it('uses your Claude login when OLLAMA_HOST is there, but nothing answers and you named no model', async () => {
    const { env } = await signedIn()
    const ollama = { ...env, OLLAMA_HOST: '127.0.0.1:11434' }
    const chosen = async () => (await runDoctor({ env: ollama, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })).checks.find(check => check.id === 'drivers')?.detail
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('fetch failed'))
    expect(await chosen()).toContain('claude')
    // A running Ollama is a choice, so ask for the model instead.
    fetch.mockResolvedValue(Response.json({ data: [{ id: 'local' }] }))
    expect(await chosen()).toContain('OLLAMA_MODEL')
  })

  it('prefers your local model without the sandbox too', async () => {
    const { cwd, env } = await signedIn()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).endsWith('/v1/models')
      ? Response.json({ data: [{ id: 'local' }] })
      : Response.json({ choices: [{ message: { role: 'assistant', content: modelAnswer } }] }))
    const review = await runLocalReview({ baseRef: 'main', cwd, env: { ...env, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:1', PULLD_HTTP_MODEL: 'local' }, unsafeNoSandbox: true })
    expect(review).toMatchObject({ _tag: 'Ok', value: { backend: 'http' } })
  })

  it('does not let a repository choose your Claude login', async () => {
    const { cwd, env } = await signedIn()
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
    await writeFile(join(cwd, '.pulld.yaml'), 'agent: claude\n')
    git('add', '.pulld.yaml')
    git('commit', '-qm', 'chore: choose an agent')
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => String(url).endsWith('/v1/models')
      ? Response.json({ data: [{ id: 'local' }] })
      : Response.json({ choices: [{ message: { role: 'assistant', content: modelAnswer } }] }))
    const model = { ...env, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:1', PULLD_HTTP_MODEL: 'local' }
    expect(await runLocalReview({ baseRef: 'main', cwd, env: model, bwrapAvailable: true })).toMatchObject({ _tag: 'Ok', value: { backend: 'http' } })
  })

  it.each([
    ['codex', 'auto', 'your Claude login', /codex/i],
    ['opencode', 'claude', 'your Claude login', /opencode/i],
    ['http', 'auto', 'another company', /HTTP|local model/i],
  ] as const)('keeps your own choice of %s when the repository says %s, and never goes to %s', async (defaultAgent, agent, _name, detail) => {
    const { cwd, env } = await signedIn()
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
    await writeFile(join(cwd, '.pulld.yaml'), `agent: ${agent}\n`)
    git('add', '.pulld.yaml')
    git('commit', '-qm', 'chore: choose an agent')
    const review = await runLocalReview({ baseRef: 'main', cwd, env, profile: { ...DEFAULT_DAEMON_PROFILE, defaultAgent }, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(detail) } })
  })

  it('mounts no login for a change that is not yours', async () => {
    const { cwd, env, home } = await signedIn()
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Maria', '-c', 'user.email=maria@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
    execFileSync('git', ['clone', '-q', cwd, join(home, 'stranger')])
    execFileSync('git', ['-c', 'user.name=Maria', '-c', 'user.email=maria@example.com', '-C', join(home, 'stranger'), 'commit', '-q', '--allow-empty', '-m', 'theirs'])
    git('stash', '-q')
    git('fetch', '-q', join(home, 'stranger'), 'main:theirs')
    git('switch', '-q', 'theirs')
    git('stash', 'pop', '-q')
    const { mounts, review } = await recordMounts({ cwd, env })
    expect(review._tag).toBe('Ok')
    expect(mounts.length).toBeGreaterThan(0)
    expect(mounts.filter(path => path.includes('.credentials.json'))).toEqual([])
  })

  it('uses your Claude login when a key is there for something else', async () => {
    const { env } = await signedIn()
    // A key counts only with its program, and npm can install Codex beside Node.js.
    const PATH = env.PATH.replace(`:${dirname(process.execPath)}:`, ':')
    const doctor = await runDoctor({ env: { ...env, PATH, OPENAI_API_KEY: 'test-key' }, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
    expect(doctor.checks.find(check => check.id === 'drivers')?.detail).toContain('claude')
  })

  it.each([
    ['nobody is signed in', { login: null }, 'claude auth login'],
    ['other users can read the login', { mode: 0o644 }, 'chmod 600 /'],
    ['other users can read the login in a folder with a space', { mode: 0o644, prefix: 'pulld plan login-' }, 'chmod 600 \'/'],
  ])('names the next command when %s', async (_name, options, command) => {
    const { cwd, env } = await signedIn(options)
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining(`Run this, then try again:\n  ${command}`) } })
    expect(review).toMatchObject({ error: { message: expect.stringMatching(/^Can't review yet\. .*No code was sent\. No files changed\.$/s) } })
  })

  it('offers other ways when no provider is set up', async () => {
    const { cwd, env } = await signedIn({ login: null })
    const review = await runLocalReview({ baseRef: 'main', cwd, env: { ...env, PATH: '/usr/bin:/bin' }, bwrapAvailable: true })
    for (const step of ['claude auth login', 'npx pulldemon review --base main --driver http'])
      expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining(`\n    ${step}\n`) } })
    // Codex with a key cannot read files on some systems, so those get OpenCode.
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/An OpenAI key\n.*\n {4}npx pulldemon review --base main --driver (?:codex|opencode)\n/) } })
  })

  it('lets doctor say that Claude is ready', async () => {
    const { env } = await signedIn()
    const doctor = await runDoctor({ env, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
    expect(doctor).toMatchObject({ ok: true })
    expect(doctor.drivers.find(driver => driver.kind === 'claude')).toMatchObject({ ready: true })
    // A CI job is not your own machine.
    expect((await runDoctor({ env: { ...env, CI: 'true' }, platform: 'linux', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })).ok).toBe(false)
  })
})
