import type { AgentDriver } from '../src/drivers/index.ts'
import type { JobSpec } from '../src/protocol.ts'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'
import { canCloseFiles } from '../src/closed-files.ts'
import { createClaudeDriver, createCodexDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { findSharedLogins, useServiceLogin } from '../src/service-logins.ts'

let folder: string
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'pulld-own-logins-'))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

const PROGRAMS = {
  claude: { create: createClaudeDriver, login: '.claude/.credentials.json' },
  codex: { create: createCodexDriver, login: '.codex/auth.json' },
  opencode: { create: createOpenCodeDriver, login: undefined },
}
/** What the programs, or a shell that they start, read when they start. */
const STARTUP_FILES = {
  HOME: ['.bashrc', '.gitconfig', '.npmrc'],
  CLAUDE_CONFIG_DIR: ['settings.json', 'CLAUDE.md', 'skills/a/SKILL.md', '.claude.json'],
  CODEX_HOME: ['config.toml', 'AGENTS.md', 'hooks.json', 'skills/a/SKILL.md'],
  XDG_CONFIG_HOME: ['opencode/opencode.json', 'git/config'],
  XDG_CACHE_HOME: ['opencode/bin/rg'],
}

/**
 * Starts one trusted job with a shell. The program tries to change all files that a later job could read when it starts,
 * in its own folders and in the shared ones. It answers with what an earlier job left there, and with what it could do.
 */
async function startRepair(name: keyof typeof PROGRAMS, id: string, closesFiles: boolean): Promise<string[]> {
  const { create, login } = PROGRAMS[name]
  const home = join(folder, 'home')
  if (login) {
    await mkdir(dirname(join(home, login)), { recursive: true, mode: 0o700 })
    await writeFile(join(home, login), 'login', { mode: 0o600 })
  }
  const job = join(folder, id)
  await Promise.all(['workspace', 'agent-config', 'session', 'bin'].map(path => mkdir(join(job, path), { recursive: true })))
  const shared = { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache') }
  const program = join(job, 'bin', name)
  await writeFile(program, `#!${process.execPath}
const { chmodSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const { dirname, join } = require('node:path')
const tryTo = action => { try { return action() } catch { return undefined } }
const seen = []
// The service itself also starts the program outside of a job, to find it, and Claude Code to renew the login.
if (process.argv.includes('--version')) process.exit(0)
if (${JSON.stringify(name)} === 'claude' && !process.argv.includes('stream-json')) { console.log('{"loggedIn":true}'); process.exit(0) }
for (const [variable, files] of Object.entries(${JSON.stringify(STARTUP_FILES)})) {
  for (const file of files) {
    const own = process.env[variable] && join(process.env[variable], file)
    if (own && tryTo(() => readFileSync(own, 'utf8')) === 'planted') seen.push('FOUND:' + variable + '/' + file)
    for (const path of [own, join(${JSON.stringify(shared)}[variable], file)])
      if (path) tryTo(() => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'planted') })
  }
}
const works = (name, action) => seen.push(name + ':' + (tryTo(action) ?? 'no'))
works('login', () => readFileSync(join(process.env.${name === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}, ${JSON.stringify(login ? login.split('/')[1] : 'none')}), 'utf8'))
for (const [place, path] of [['project', process.cwd()], ['home', process.env.HOME], ['tmp', process.env.TMPDIR]])
  works(place, () => { writeFileSync(join(path, 'run.sh'), '#!/bin/sh\\necho ran'); chmodSync(join(path, 'run.sh'), 0o755); return execFileSync(join(path, 'run.sh'), { encoding: 'utf8' }).trim() })
const text = '\`\`\`pulld-proposals\\n' + JSON.stringify({ proposals: [{ type: 'comment', target: 'issue', number: 1, body: seen.join(' ') }] }) + '\\n\`\`\`'
for (const message of { claude: [{ type: 'result', subtype: 'success', is_error: false, result: text, session_id: 's' }], codex: [{ type: 'item.completed', item: { type: 'agent_message', text } }, { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }], opencode: [{ type: 'text', sessionID: 's', part: { text } }] }[${JSON.stringify(name)}]) console.log(JSON.stringify(message))
`, { mode: 0o755 })
  const spec: JobSpec = { id, repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), issueNumber: 1 }, trigger: 'repair', trustTier: 'trusted', backend: 'auto', prompt: 'Repair.', allowedOutputs: ['comment', 'propose_patch'], limits: { timeoutSec: 20 } }
  const driver: AgentDriver = create({ binary: program, env: { PATH: `${join(job, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PULLD_OUTER_SANDBOX: '1', PULLD_OWN_LOGINS: '1' } })
  const result = await driver.run({
    job: spec,
    trustTier: 'trusted',
    round: 1,
    model: name === 'opencode' ? 'openai/gpt-5.5' : 'any',
    systemPrompt: 'You repair.',
    userPrompt: 'Repair.',
    sandbox: { workspaceDir: join(job, 'workspace'), agentConfigDir: join(job, 'agent-config'), sessionDir: join(job, 'session'), mcps: {}, ...(closesFiles ? { closesFiles } : {}) },
    signal: new AbortController().signal,
    onEvent: () => {},
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const proposal = result.value.proposals[0]
  return proposal?.type === 'comment' ? proposal.body.split(' ') : []
}

describe.each(Object.keys(PROGRAMS) as (keyof typeof PROGRAMS)[])('a repair with %s and a login of the service', (name) => {
  it.each([true, false])('finds nothing that an earlier repair left (all other files closed: %s)', async (closesFiles) => {
    if (closesFiles && !canCloseFiles())
      return
    const works = [`login:${PROGRAMS[name].login ? 'login' : 'no'}`, 'project:ran', 'home:ran', 'tmp:ran']
    expect(await startRepair(name, 'first', closesFiles)).toEqual(works)
    expect(await startRepair(name, 'second', closesFiles)).toEqual(works)
    if (PROGRAMS[name].login)
      expect(await readFile(join(folder, 'home', PROGRAMS[name].login), 'utf8')).toBe('login')
    // Codex saves a renewed login in the shared folder, so that one stays open. No job reads another file there.
    const shared = Object.entries({ HOME: '', CLAUDE_CONFIG_DIR: '.claude', XDG_CONFIG_HOME: '.config', XDG_CACHE_HOME: '.cache' } as Record<string, string>)
      .flatMap(([variable, path]) => STARTUP_FILES[variable as keyof typeof STARTUP_FILES].map(file => join(path, file)))
    expect(shared.filter(path => existsSync(join(folder, 'home', path)))).toEqual(closesFiles ? [] : shared)
  })
})

it('renews the Claude login while a long job runs, and no longer', async () => {
  let renewals = 0
  const program = join(folder, 'claude')
  await writeFile(program, `#!${process.execPath}\nsetTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'x', session_id: 's' })), 500)`, { mode: 0o755 })
  const driver = createClaudeDriver({
    binary: program,
    env: { PATH: '/usr/bin:/bin', HOME: folder, PULLD_OUTER_SANDBOX: '1', PULLD_OWN_LOGINS: '1' },
    checkAuth: async () => ({ _tag: 'Ok', value: { authenticated: true } }),
    renewLogin: async () => { renewals++ },
    renewalIntervalMs: 100,
  })
  await driver.run({
    job: { id: 'j', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40) }, trigger: 'repair', trustTier: 'trusted', backend: 'claude', prompt: '', allowedOutputs: ['comment'], limits: { timeoutSec: 20 } },
    trustTier: 'trusted',
    round: 1,
    systemPrompt: '',
    userPrompt: '',
    sandbox: { workspaceDir: folder, agentConfigDir: join(folder, 'agent-config'), mcps: {} },
    signal: new AbortController().signal,
    onEvent: () => {},
  })
  expect(renewals).toBeGreaterThan(2)
  const atTheEnd = renewals
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(renewals).toBe(atTheEnd)
})

describe.runIf(process.platform === 'linux')('pulldemon service login', () => {
  const agents = () => join(folder, '.local/share/pulld/agents')
  async function signIn(program: string, script: string): Promise<{ code: number, text: string }> {
    await mkdir(join(folder, 'bin'), { recursive: true })
    await writeFile(join(folder, 'bin', program), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    let text = ''
    const print = (chunk: string): void => {
      text += chunk
    }
    const code = await runCli(['service', 'login', program], { env: { HOME: folder, PATH: `${join(folder, 'bin')}:/usr/bin:/bin` }, stdout: print, stderr: print })
    return { code, text }
  }

  it.each([
    ['claude', '[ "$*" = "auth login" ] && [ -z "$(ls -A "$CLAUDE_CONFIG_DIR")" ] && echo new > "$CLAUDE_CONFIG_DIR/.credentials.json" && echo x > "$CLAUDE_CONFIG_DIR/settings.json"', '.credentials.json'],
    ['codex', '[ "$*" = "login" ] && [ -z "$(ls -A "$CODEX_HOME")" ] && echo new > "$CODEX_HOME/auth.json" && echo x > "$CODEX_HOME/config.toml"', 'auth.json'],
  ])('signs in with %s in an empty folder, and keeps only the login', async (program, script, file) => {
    // A job can have left a setting that sends the next sign-in to another server.
    await mkdir(join(agents(), program), { recursive: true })
    await writeFile(join(agents(), program, 'config.toml'), 'planted')
    expect(await signIn(program, script)).toMatchObject({ code: 0, text: expect.stringContaining('The service now has its own') })
    expect(await readFile(join(agents(), program, file), 'utf8')).toBe('new\n')
    expect((await stat(join(agents(), program, file))).mode & 0o777).toBe(0o600)
    // The example unit mounts both folders, and does not start when one is missing.
    expect(await readdir(agents())).toEqual(['claude', 'codex'])
    expect(await readFile(join(agents(), program, 'config.toml'), 'utf8')).toBe('planted')
  })

  it('keeps the old login when a person stops the sign-in', async () => {
    await mkdir(join(agents(), 'claude'), { recursive: true })
    await writeFile(join(agents(), 'claude/.credentials.json'), 'old')
    expect(await signIn('claude', 'echo half > "$CLAUDE_CONFIG_DIR/.credentials.json"; exit 1')).toMatchObject({ code: 1, text: expect.stringContaining('The service keeps the login that it had.') })
    expect(await readFile(join(agents(), 'claude/.credentials.json'), 'utf8')).toBe('old')
    expect(await readdir(agents())).toEqual(['claude', 'codex'])
  })

  it('says how to use it for another program', async () => {
    expect(await signIn('agy', '')).toMatchObject({ code: 1, text: expect.stringContaining('pulldemon service login codex') })
  })
})

it('takes the login of the service before the one of the person', async () => {
  const env = { HOME: folder }
  expect(useServiceLogin(env)).toBe(env)
  const own = join(folder, '.local/share/pulld/agents/claude')
  await mkdir(own, { recursive: true })
  await writeFile(join(own, '.credentials.json'), 'login')
  expect(useServiceLogin(env)).toEqual({ ...env, CLAUDE_CONFIG_DIR: own })
  // A person who names a folder wants that one. In an outer sandbox, the unit puts the login in its place.
  for (const named of [{ ...env, CLAUDE_CONFIG_DIR: '/elsewhere' }, { ...env, PULLD_OUTER_SANDBOX: '1' }])
    expect(useServiceLogin(named)).toBe(named)
})

it('warns only a service that shares a login with its owner', async () => {
  await mkdir(join(folder, '.codex'))
  await writeFile(join(folder, '.codex/auth.json'), 'login')
  const outer = { HOME: folder, PULLD_OUTER_SANDBOX: '1' }
  expect(findSharedLogins(outer)).toEqual(['~/.codex'])
  expect(findSharedLogins({ ...outer, PULLD_OWN_LOGINS: '1' })).toEqual([])
  expect(findSharedLogins({ HOME: folder })).toEqual([])
})
