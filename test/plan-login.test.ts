import type { AgentDriver } from '../src/drivers/types.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { runDoctor, runLocalReview } from '../src/index.ts'

const canRunBwrap = spawnSync('bwrap', ['--unshare-pid', '--ro-bind', '/', '/', 'true']).status === 0
const dirs: string[] = []

afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

const proposal = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: 'saw FILES', comments: [], findings: [] }
const answer = JSON.stringify({
  type: 'result',
  is_error: false,
  result: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [proposal] })}\n\`\`\``,
})

/**
 * Stands in for Claude Code. It reports every file that it can see in the home folder,
 * and it saves a new login the way Claude does after a refresh.
 */
const FAKE_CLAUDE = `
login="$HOME/.claude/.credentials.json"
if [ "$1" = auth ]; then echo '{"loggedIn":true}'; exit 0; fi
cat > /dev/null
case "$(cat "$login")" in
  *refuse*) echo ' tried' >> "$login"; echo 'OAuth token has expired (401)' >&2; exit 1 ;;
  *stale*) echo fresh > "$login"; echo 'OAuth token has expired (401)' >&2; exit 1 ;;
esac
files=$(cd "$HOME" && find . -type f | sort | tr '\\n' ' ')
echo refreshed > "$login"
cat <<'ANSWER' | sed "s|FILES|$files|"
${answer.replaceAll('$', '\\$')}
ANSWER
`

type Install = 'native' | 'npm' | 'nvm' | 'fnm'

/** A home folder with a signed-in Claude Code, private files beside the login, and a checkout with edits. */
async function signedIn(options: { install?: Install, login?: string | null, mode?: number } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-plan-login-'))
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

describe('a review on your own Claude login', () => {
  it.skipIf(!canRunBwrap).each<[Install, string[]]>([
    ['native', ['.local/share/claude/versions/2.1.0']],
    ['npm', ['npm/lib/node_modules/@anthropic-ai/claude-code/bin/claude', 'npm/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
    ['nvm', ['.nvm/versions/node/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude', '.nvm/versions/node/v24/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
    ['fnm', ['fnm/v24/lib/node_modules/@anthropic-ai/claude-code/bin/claude', 'fnm/v24/lib/node_modules/@anthropic-ai/claude-code/code.sh']],
  ])('works with a %s install, and shows Claude nothing else in your home folder', async (install, program) => {
    const { cwd, env, login } = await signedIn({ install })
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed', backend: 'claude', summary: `saw ${['.claude/.credentials.json', ...program].map(file => `./${file}`).join(' ')}` } })
    // Claude refreshes a login while it works. The new one must reach your own file.
    expect(await readFile(login, 'utf8')).toBe('refreshed\n')
  })

  it.skipIf(!canRunBwrap)('tries once more when the login changed during the review', async () => {
    const { cwd, env } = await signedIn({ login: 'stale' })
    expect(await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })).toMatchObject({ _tag: 'Ok', value: { status: 'reviewed' } })
  })

  it.skipIf(!canRunBwrap)('stops after two tries, and names the sign-in command', async () => {
    const { cwd, env, login } = await signedIn({ login: 'refuse' })
    expect(await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('\n  claude auth login\n') } })
    expect((await readFile(login, 'utf8')).match(/tried/g)).toHaveLength(2)
  })

  it('mounts the login file alone, and writable', async () => {
    const { cwd, env, login, home } = await signedIn()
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
    await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true, drivers: [driver] })
    const at = mounts.indexOf(login)
    expect(mounts.slice(at - 1, at + 2)).toEqual(['--bind', login, login])
    expect(mounts.filter(arg => arg.startsWith(home)).sort()).toEqual([
      login,
      login,
      ...['.local/bin', '.local/share/claude/versions/2.1.0'].flatMap(path => [join(home, path), join(home, path)]),
    ].sort())
  })

  it.each([
    ['nobody is signed in', { login: null }, 'claude auth login'],
    ['other users can read the login', { mode: 0o644 }, 'chmod 600'],
  ])('names the next command when %s', async (_name, options, command) => {
    const { cwd, env } = await signedIn(options)
    const review = await runLocalReview({ baseRef: 'main', cwd, env, bwrapAvailable: true })
    expect(review).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration', message: expect.stringContaining(`Run this, then try again:\n  ${command}`) } })
    expect(review).toMatchObject({ error: { message: expect.stringMatching(/^Can't review yet\. .*No code was sent\. No files changed\.$/s) } })
  })

  it('offers other ways when no provider is set up', async () => {
    const { cwd, env } = await signedIn()
    const review = await runLocalReview({ baseRef: 'main', cwd, env: { ...env, PATH: '/usr/bin:/bin' }, bwrapAvailable: true })
    for (const step of ['claude auth login', 'npx pulldemon review --driver http', 'npx pulldemon review --driver codex'])
      expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining(`\n    ${step}\n`) } })
  })

  it('never tells a Mac user that they are signed out', async () => {
    const { cwd, env } = await signedIn({ login: null })
    const doctor = await runDoctor({ env, platform: 'darwin', checkSandbox: () => ({ status: 'pass', detail: 'Ready.' }) })
    const review = await runLocalReview({ baseRef: 'main', cwd, env, platform: 'darwin', probeSandbox: () => true })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/could not check your Claude login\.[\s\S]*claude auth status/) } })
    expect(JSON.stringify([doctor, review])).not.toContain('not signed in')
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
