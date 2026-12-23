import type { DriverSandboxPaths } from '../src/drivers/index.ts'
import type { JobSpec } from '../src/protocol.ts'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canCloseFiles, closeFiles } from '../src/closed-files.ts'
import { createAgyDriver, createClaudeDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { detectSandboxBackend, prepareJobSandbox } from '../src/sandbox.ts'
import { ok } from '../src/types.ts'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pulld-closed-files-'))
  await Promise.all(['read', 'write', 'other'].map(name => mkdir(join(folder, name))))
  await Promise.all(['read', 'other'].map(name => writeFile(join(folder, name, 'file'), name)))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(folder, { recursive: true, force: true })
})

it('says no on a system that cannot do it', () => {
  expect(canCloseFiles('darwin')).toBe(false)
})

describe.runIf(canCloseFiles())('closeFiles', () => {
  function run(script: string, env: NodeJS.ProcessEnv = {}): string {
    const { command, args } = closeFiles({ read: [join(folder, 'read')], write: [join(folder, 'write')] }, '/bin/sh', ['-c', script])
    return spawnSync(command, args, { cwd: folder, env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' }).stdout
  }

  it('opens only what the program needs', async () => {
    expect(run('cat read/file; cat other/file || echo no; ls other || echo no; echo x > read/new || echo no; echo x > write/new && cat write/new')).toBe('readno\nno\nno\nx\n')
    expect(run('cat other/file; echo x > /dev/null && echo yes')).toBe('yes\n')
  })

  it('follows a link to the file that it names, and to no other', async () => {
    await symlink(join(folder, 'other', 'file'), join(folder, 'read', 'link'))
    expect(run('cat read/link || echo no')).toBe('no\n')
    const { command, args } = closeFiles({ read: [join(folder, 'read', 'link')] }, 'cat', [join(folder, 'read', 'link')])
    expect(spawnSync(command, args, { encoding: 'utf8' }).stdout).toBe('other')
  })

  it('cannot look into a process outside', () => {
    expect(run(`cat /proc/${process.pid}/environ || echo no; cat /proc/${process.pid}/fd/1 || echo no; cat /proc/self/environ | grep -c OWN`, { OWN: '1' })).toBe('no\nno\n1\n')
  })
})

/** A stand-in agent program. It tries to open each file that the prompt names, and answers with the ones that it could read. */
async function startReview(createDriver: typeof createClaudeDriver | typeof createOpenCodeDriver | typeof createAgyDriver, name: string, withoutLogin: boolean, hasOwnSandbox = false): Promise<string[]> {
  const home = join(folder, 'home')
  const files = {
    claudeLogin: '.claude/.credentials.json',
    claudeState: '.claude.json',
    transcript: '.claude/projects/old.jsonl',
    codexLogin: '.codex/auth.json',
    openCodeLogin: '.local/share/opencode/auth.json',
    antigravityLogin: '.gemini/oauth_creds.json',
    profile: '.config/pulld/profile.yaml',
  }
  for (const [file, path] of Object.entries(files)) {
    await mkdir(dirname(join(home, path)), { recursive: true })
    await writeFile(join(home, path), file, { mode: 0o600 })
  }
  const job = join(folder, 'job')
  await Promise.all(['workspace', 'agent-config', 'session', 'bin'].map(path => mkdir(join(job, path), { recursive: true })))
  await writeFile(join(job, 'workspace/a.ts'), 'project')
  await writeFile(join(folder, 'other/job.txt'), 'otherJob')
  const paths = [...Object.values(files).map(path => join(home, path)), join(job, 'workspace/a.ts'), join(folder, 'other/job.txt')]
  const spec: JobSpec = { id: 'j', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), issueNumber: 1 }, trigger: 'issue_comment', trustTier: 'trusted', backend: 'auto', prompt: 'Answer.', allowedOutputs: ['comment'], limits: { timeoutSec: 20 } }
  let sandbox: DriverSandboxPaths = { workspaceDir: join(job, 'workspace'), agentConfigDir: join(job, 'agent-config'), sessionDir: join(job, 'session'), mcps: {}, closesFiles: true }
  if (hasOwnSandbox) {
    vi.stubEnv('HOME', home)
    const prepared = await prepareJobSandbox({ job: spec, agent: 'claude', profile: DEFAULT_DAEMON_PROFILE, sandboxBackend: 'bwrap', baseTempDir: job, loginFile: join(home, files.claudeLogin), loginIsReadOnly: true })
    if (prepared._tag === 'Err')
      throw new Error(prepared.error.message)
    sandbox = prepared.value.paths
    await writeFile(join(sandbox.workspaceDir, 'a.ts'), 'project')
    paths.push(join(sandbox.workspaceDir, 'a.ts'))
  }
  const program = join(job, 'bin', name)
  await writeFile(program, `#!${process.execPath}
const { mkdirSync, readFileSync, writeFileSync, renameSync } = require('node:fs')
const name = ${JSON.stringify(name)}
const tryTo = action => { try { return action() } catch { return undefined } }
const seen = ${JSON.stringify(paths)}.map(path => tryTo(() => readFileSync(path, 'utf8'))).filter(Boolean)
const config = process.env.CLAUDE_CONFIG_DIR
if (config) {
if (tryTo(() => readFileSync(config + '/.credentials.json', 'utf8')) === 'claudeLogin') seen.push('loginThroughLink')
if (tryTo(() => { writeFileSync(config + '/.credentials.json', 'x'); return true }) || tryTo(() => { writeFileSync(config + '/new', 'x'); renameSync(config + '/new', config + '/.credentials.json'); return true })) seen.push('REPLACED')
if (tryTo(() => { writeFileSync(config + '/projects/t', 'x'); return true })) seen.push('ownTranscript')
}
for (const kind of ['CACHE', 'STATE']) {
  const own = process.env['XDG_' + kind + '_HOME'] + '/opencode'
  if (name === 'opencode' && tryTo(() => { mkdirSync(own, { recursive: true }); writeFileSync(own + '/planted', 'x'); return true })) seen.push('own' + kind)
}
const text = '\`\`\`pulld-proposals\\n' + JSON.stringify({ proposals: [{ type: 'comment', target: 'issue', number: 1, body: seen.join(' ') }] }) + '\\n\`\`\`'
if (name === 'agy') console.log(JSON.stringify({ event: 'init', init: { agent: 'pulldemon' } }))
console.log(JSON.stringify(name === 'agy' ? { event: 'result', result: { status: 'SUCCESS', response: text } } : name === 'claude' ? { type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's' } : { type: 'text', sessionID: 's', part: { text } }))
`, { mode: 0o755 })
  const driver = createDriver({ binary: program, env: { PATH: `${join(job, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home }, checkAuth: async () => ok({ authenticated: true }) } as never)
  const result = await driver.run({
    job: spec,
    trustTier: 'untrusted',
    round: 1,
    model: 'openai/gpt-5.5',
    systemPrompt: 'You answer.',
    userPrompt: 'Answer.',
    ...(withoutLogin ? { withoutLogin } : {}),
    sandbox,
    signal: new AbortController().signal,
    onEvent: () => {},
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const proposal = result.value.proposals[0]
  return proposal?.type === 'comment' ? proposal.body.split(' ') : []
}

describe.runIf(canCloseFiles())('a review with closed files', () => {
  it('shows Claude the project and its own login, which it cannot replace', async () => {
    expect(await startReview(createClaudeDriver, 'claude', false)).toEqual(['claudeLogin', 'project', 'loginThroughLink', 'ownTranscript'])
    expect(await readFile(join(folder, 'home/.claude/.credentials.json'), 'utf8')).toBe('claudeLogin')
  })

  it.each([
    [false, ['openCodeLogin', 'project', 'ownCACHE', 'ownSTATE']],
    [true, ['project', 'ownCACHE', 'ownSTATE']],
  ])('shows OpenCode the project, and its login only when the job may use it (without a login: %s)', async (withoutLogin, seen) => {
    expect(await startReview(createOpenCodeDriver, 'opencode', withoutLogin)).toEqual(seen)
    // OpenCode starts programs from its cache. A change from outside must leave nothing there for the next job.
    expect(['.cache', '.local/state'].map(path => existsSync(join(folder, 'home', path, 'opencode/planted')))).toEqual([!withoutLogin, !withoutLogin])
  })

  it('renews an old Claude login before the review, and finishes that when somebody cancels the job', async () => {
    const home = join(folder, 'home')
    await mkdir(join(home, '.claude'), { recursive: true })
    await writeFile(join(home, '.claude/.credentials.json'), 'old', { mode: 0o600 })
    const program = join(folder, 'claude')
    // Anthropic refuses the old login after half of this time. The new one is saved only at the end.
    await writeFile(program, `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs')
appendFileSync(${JSON.stringify(join(folder, 'calls'))}, process.argv.includes('auth') ? 'status ' : 'start ')
if (process.argv.includes('auth')) console.log('{"loggedIn":true}')
else process.stdin.on('data', text => String(text) === '/cost' && setTimeout(() => writeFileSync(${JSON.stringify(join(home, '.claude/.credentials.json'))}, 'new'), 400))
`, { mode: 0o755 })
    const controller = new AbortController()
    const running = createClaudeDriver({ binary: program, env: { PATH: '/usr/bin:/bin', HOME: home } }).run({
      job: { id: 'j', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40) }, trigger: 'pr_review', trustTier: 'trusted', backend: 'claude', prompt: 'x', allowedOutputs: ['post_review'], limits: { timeoutSec: 20 } },
      trustTier: 'untrusted',
      round: 1,
      systemPrompt: '',
      userPrompt: '',
      sandbox: { workspaceDir: folder, agentConfigDir: join(folder, 'agent-config'), mcps: {}, closesFiles: true },
      signal: controller.signal,
      onEvent: () => {},
    })
    setTimeout(() => controller.abort(), 200)
    expect(await running).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('cancelled') } })
    const login = () => readFile(join(home, '.claude/.credentials.json'), 'utf8')
    expect(await login()).toBe('old')
    await vi.waitFor(async () => expect(await login()).toBe('new'), 5000)
    expect(await readFile(join(folder, 'calls'), 'utf8')).toBe('start ')
  })

  it('shows Antigravity the project and its own folder, without which it does not start', async () => {
    expect(await startReview(createAgyDriver, 'agy', false)).toEqual(['antigravityLogin', 'project'])
  })
})

it.runIf(detectSandboxBackend({ requested: 'bwrap' })._tag === 'Ok')('shows Claude its own login in a sandbox for each job, and Claude cannot replace it', async () => {
  expect(await startReview(createClaudeDriver, 'claude', false, true)).toEqual(['claudeLogin', 'project', 'loginThroughLink', 'ownTranscript'])
  expect(await readFile(join(folder, 'home/.claude/.credentials.json'), 'utf8')).toBe('claudeLogin')
})
