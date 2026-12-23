import type { AgentDriver, DriverRunContext, DriverSandboxPaths } from '../src/drivers/index.ts'
import type { TrustTier } from '../src/protocol.ts'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createAgyDriver, createCodexDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { buildDockerCommand } from '../src/sandbox.ts'

interface Start {
  cwd: string
  args: string[]
  env: Record<string, string>
  prompt: string
}

let root: string
let sandbox: DriverSandboxPaths

/** A stand-in program. It saves how it was started, then answers with the file path that the test gives it. */
async function install(name: string, answer: string, agent = 'pulldemon'): Promise<void> {
  const review = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'comment', target: 'issue', number: 1, body: answer }] })}\n\`\`\``
  const events = {
    agy: [{ event: 'init', init: { agent } }, { event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: review } }],
    opencode: [{ type: 'text', sessionID: 'c', part: { text: review } }],
    codex: [{ type: 'turn.completed', message: review }],
  }[name]
  const file = join(root, 'bin', name)
  await writeFile(file, `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const start = { cwd: process.cwd(), args: process.argv.slice(2), env: process.env, prompt: readFileSync(0, 'utf8') }
writeFileSync(${JSON.stringify(join(root, 'start.json'))}, JSON.stringify(start))
for (const event of ${JSON.stringify(events)})
  console.log(JSON.stringify(event))
`)
  await chmod(file, 0o755)
}

/** `trustTier` is for the agent. The daemon sets it lower than the trust in the job for a review. */
async function run(driver: AgentDriver, trustTier: TrustTier, model: string | undefined = 'openai/gpt-5.5', jobTier = trustTier): Promise<{ start: Start, body: string | undefined }> {
  const ctx: DriverRunContext = {
    job: { id: 'j', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), issueNumber: 1 }, trigger: 'issue_opened', trustTier: jobTier, backend: 'auto', prompt: 'Triage.', allowedOutputs: ['comment'], limits: { timeoutSec: 20 } },
    trustTier,
    round: 1,
    ...(model ? { model } : {}),
    systemPrompt: 'You triage issues.',
    userPrompt: 'Triage this issue.',
    sandbox,
    signal: new AbortController().signal,
    onEvent: () => {},
  }
  const result = await driver.run(ctx)
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const proposal = result.value.proposals[0]
  return {
    start: JSON.parse(await readFile(join(root, 'start.json'), 'utf8')) as Start,
    body: proposal?.type === 'comment' ? proposal.body : undefined,
  }
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'pulld-start-')))
  sandbox = { workspaceDir: join(root, 'workspace'), agentConfigDir: join(root, 'agent-config'), mcps: {} }
  await Promise.all(['workspace', 'agent-config', 'bin'].map(name => mkdir(join(root, name))))
  await writeFile(join(root, 'workspace', 'a.ts'), '1')
})

afterEach(() => rm(root, { recursive: true, force: true }))

describe.each([
  ['agy', createAgyDriver, ['.agents']],
  ['opencode', createOpenCodeDriver, []],
] as const)('%s on an untrusted job', (name, createDriver, ownFiles) => {
  const driver = (): AgentDriver => createDriver({ binary: join(root, 'bin', name) })

  it('starts in a folder of its own and says where the project is', async () => {
    await install(name, 'Fine.')
    const { start } = await run(driver(), 'untrusted')
    expect(start.cwd).not.toBe(sandbox.workspaceDir)
    expect(start.cwd.startsWith(sandbox.workspaceDir)).toBe(false)
    expect(await readdir(start.cwd)).toEqual(ownFiles)
    expect(start.prompt).toContain(sandbox.workspaceDir)
  })

  it('starts there inside a sandbox command too', async () => {
    await install(name, 'Fine.')
    // Bubblewrap and Docker both enter the project before they start the command.
    sandbox.wrapCommand = (command, args, env) => ({ command: 'sh', args: ['-c', 'cd "$1" && shift && exec "$@"', 'sh', sandbox.workspaceDir, command, ...args], env })
    const { start } = await run(driver(), 'untrusted')
    expect(await readdir(start.cwd)).toEqual(ownFiles)
  })

  it('names the project folder of a Docker image', async () => {
    await install(name, 'See /pulld/workspace/src/a.ts')
    let docker: string[] = []
    sandbox.guardNodePath = 'node'
    sandbox.wrapCommand = (command, args, env) => {
      docker = buildDockerCommand({ workspaceDir: sandbox.workspaceDir, agentConfigDir: sandbox.agentConfigDir, trustTier: 'untrusted', dockerImage: 'image' }, command, args, env).args
      return { command, args, env }
    }
    const { start, body } = await run(driver(), 'untrusted')
    expect(start.prompt).toContain('/pulld/workspace')
    expect(start.prompt).not.toContain(sandbox.workspaceDir)
    expect(docker[docker.indexOf('image') + 4]).toBe('/pulld/agent-config/start')
    expect(body).toBe('See src/a.ts')
  })

  it('answers with paths inside the project', async () => {
    await install(name, `See ${sandbox.workspaceDir}/src/a.ts`)
    expect((await run(driver(), 'untrusted')).body).toBe('See src/a.ts')
  })

  it('starts a trusted job in the project', async () => {
    await install(name, 'Fine.')
    const { start } = await run(driver(), 'trusted')
    expect(start.cwd).toBe(sandbox.workspaceDir)
    expect(start.prompt).not.toContain(sandbox.workspaceDir)
  })
})

it('gives OpenCode only our settings, and lets it read only the project', async () => {
  await install('opencode', 'Fine.')
  const { start } = await run(createOpenCodeDriver({ binary: join(root, 'bin/opencode') }), 'untrusted')
  expect(start.env.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('true')
  const { permission } = JSON.parse(start.env.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, unknown> }
  // OpenCode uses the last rule that matches, so the rule for all tools comes first.
  expect(Object.keys(permission)[0]).toBe('*')
  expect(permission['*']).toBe('deny')
  expect(Object.keys(permission).filter(tool => permission[tool] === 'allow')).toEqual(['read', 'glob', 'grep'])
  expect(Object.entries(permission.external_directory as object)).toEqual([
    ['*', 'deny'],
    [sandbox.workspaceDir, 'allow'],
    [`${sandbox.workspaceDir}/*`, 'allow'],
  ])
})

it('lets OpenCode read the skills of the operator when it reviews a trusted change', async () => {
  await install('opencode', 'Fine.')
  const { start } = await run(createOpenCodeDriver({ binary: join(root, 'bin/opencode') }), 'untrusted', undefined, 'trusted')
  const { permission } = JSON.parse(start.env.OPENCODE_CONFIG_CONTENT!) as { permission: Record<string, unknown> }
  const skills = join(sandbox.agentConfigDir, 'skills')
  expect(Object.keys(permission).filter(tool => permission[tool] === 'allow')).toEqual(['read', 'glob', 'grep'])
  expect(permission.external_directory).toEqual({
    '*': 'deny',
    [sandbox.workspaceDir]: 'allow',
    [`${sandbox.workspaceDir}/*`]: 'allow',
    [skills]: 'allow',
    [`${skills}/*`]: 'allow',
  })
})

it('gives OpenCode a home folder of its own, and keeps the login', async () => {
  await install('opencode', 'Fine.')
  const home = join(root, 'home')
  const driver = createOpenCodeDriver({ binary: join(root, 'bin/opencode'), env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: join(root, 'state'), OPENCODE_CONFIG_DIR: home } })
  const { start } = await run(driver, 'untrusted')
  expect(start.env.HOME).toBe(start.cwd)
  expect(start.env.XDG_CONFIG_HOME).toBe(join(start.cwd, '.config'))
  expect(start.env.XDG_DATA_HOME).toBe(join(home, '.local/share'))
  expect(start.env.XDG_STATE_HOME).toBe(join(root, 'state'))
  expect(start.env.OPENCODE_CONFIG_DIR).toBeUndefined()
  expect((await run(driver, 'trusted')).start.env.HOME).toBe(home)

  // A sandbox does not show the home folder, so nothing changes there.
  sandbox.wrapCommand = (command, args, env) => ({ command, args, env })
  expect((await run(driver, 'untrusted')).start.env.HOME).toBe(home)
})

describe('an OpenCode job that cannot see the settings of the person', () => {
  const noModel = ''
  const driver = (env: NodeJS.ProcessEnv = {}): AgentDriver => createOpenCodeDriver({ binary: join(root, 'bin/opencode'), env: { PATH: process.env.PATH, HOME: join(root, 'home'), ...env } })
  const passThrough: DriverSandboxPaths['wrapCommand'] = (command, args, env) => ({ command, args, env })

  it.each([
    ['untrusted', 'no sandbox', undefined],
    ['untrusted', 'a sandbox', passThrough],
    ['trusted', 'a sandbox', passThrough],
  ] as const)('does not start without a named model when it is %s with %s', async (trustTier, _label, wrapCommand) => {
    await install('opencode', 'Fine.')
    if (wrapCommand)
      sandbox.wrapCommand = wrapCommand
    await expect(run(driver({ OPENAI_API_KEY: 'key' }), trustTier, noModel)).rejects.toThrow('PULLD_OPENCODE_MODEL')
    expect(await readdir(root)).not.toContain('start.json')
  })

  it('does not start with a model that has no provider', async () => {
    await install('opencode', 'Fine.')
    await expect(run(driver(), 'trusted', 'gpt-5.5')).rejects.toThrow('several providers can offer the same model')
    expect(await readdir(root)).not.toContain('start.json')
  })

  it('uses PULLD_OPENCODE_MODEL', async () => {
    await install('opencode', 'Fine.')
    const { start } = await run(driver({ PULLD_OPENCODE_MODEL: 'anthropic/claude-opus-5-5' }), 'untrusted', noModel)
    expect(start.args[start.args.indexOf('--model') + 1]).toBe('anthropic/claude-opus-5-5')
  })

  it('turns off the hosted OpenCode provider unless the model names it', async () => {
    await install('opencode', 'Fine.')
    const disabled = async (model: string): Promise<unknown> => JSON.parse((await run(driver(), 'untrusted', model)).start.env.OPENCODE_CONFIG_CONTENT!).disabled_providers
    expect(await disabled('openai/gpt-5.5')).toEqual(['opencode'])
    expect(await disabled('opencode/gpt-5.5')).toBeUndefined()
  })

  it('leaves the choice to OpenCode in a trusted job that can see the settings', async () => {
    await install('opencode', 'Fine.')
    const { start } = await run(driver(), 'trusted', noModel)
    expect(start.args).not.toContain('--model')
    expect(JSON.parse(start.env.OPENCODE_CONFIG_CONTENT!).disabled_providers).toBeUndefined()
  })
})

it.each([['another agent', 'default'], ['no agent name', undefined]])('refuses an untrusted agy job that runs as %s', async (_label, agent) => {
  await install('agy', 'Fine.', agent ?? '')
  const driver = createAgyDriver({ binary: join(root, 'bin/agy') })
  await expect(run(driver, 'untrusted')).rejects.toThrow('Antigravity did not start the review agent')
  await expect(run(driver, 'trusted')).resolves.toBeDefined()
})

it('says that agy has no login in a sandbox, where a new login does not help', async () => {
  const file = join(root, 'bin/agy')
  await writeFile(file, '#!/bin/sh\ncat > /dev/null\necho "Error: not logged in" >&2\nexit 1\n')
  await chmod(file, 0o755)
  const driver = createAgyDriver({ binary: file })
  await expect(run(driver, 'untrusted')).rejects.toThrow('Re-authenticate agy')
  sandbox.wrapCommand = (command, args, env) => ({ command, args, env })
  await expect(run(driver, 'untrusted')).rejects.toThrow('Antigravity cannot use your login inside a job sandbox. Use Claude Code or OpenCode for this job.')
})

it('gives agy one tool, which cannot read the home folder', async () => {
  await install('agy', 'Fine.')
  const driver = createAgyDriver({ binary: join(root, 'bin/agy'), env: { PATH: process.env.PATH, HOME: join(root, 'home') } })
  const { start } = await run(driver, 'untrusted')
  expect(start.args[start.args.indexOf('--agent') + 1]).toBe('pulldemon')
  const agent = await readFile(join(start.cwd, '.agents/agents/pulldemon.md'), 'utf8')
  expect(agent).toContain('\ntools: [read_file]\n')
  expect(agent).toContain('\ninheritCustomizations: false\n')
  const settings = JSON.parse(await readFile(start.args[start.args.indexOf('--settings') + 1]!, 'utf8')) as { permissions: { deny: string[] } }
  expect(settings.permissions.deny).toEqual(['mcp(*)', `read_file(${join(root, 'home')})`])

  // A project inside the home folder must stay readable.
  const inside = createAgyDriver({ binary: join(root, 'bin/agy'), env: { PATH: process.env.PATH, HOME: root } })
  const denied = JSON.parse(await readFile((await run(inside, 'untrusted')).start.args.at(-1)!, 'utf8')) as typeof settings
  expect(denied.permissions.deny).toEqual(['mcp(*)'])

  expect((await run(driver, 'trusted')).start.args).not.toContain('--agent')
})

it('gives Codex only our instructions and settings on an untrusted job', async () => {
  await install('codex', 'Fine.')
  const driver = createCodexDriver({ binary: join(root, 'bin/codex') })
  const untrusted = (await run(driver, 'untrusted')).start.args
  const switches = [
    'project_doc_max_bytes=0',
    'skills.include_instructions=false',
    'skills.bundled.enabled=false',
    'features.hooks=false',
    'features.plugins=false',
    'features.apps=false',
    'web_search="disabled"',
    `projects.${JSON.stringify(sandbox.workspaceDir)}.trust_level="untrusted"`,
  ]
  for (const setting of switches)
    expect(untrusted[untrusted.indexOf(setting) - 1]).toBe('-c')
  expect(untrusted).toContain('--ignore-rules')
  expect(untrusted.at(-1)).toBe('-')

  const trusted = (await run(driver, 'trusted')).start.args
  expect(trusted.filter(arg => switches.includes(arg) || arg === '--ignore-rules')).toEqual([])
})

it.each([
  ['untrusted', undefined, true],
  ['untrusted', '1', true],
  ['trusted', undefined, true],
  // These commands may use the network, so they need the proxy of the machine.
  ['trusted', '1', false],
] as const)('keeps secrets out of the commands that Codex runs on a job that is %s, with PULLD_OUTER_SANDBOX=%s', async (trustTier, outerSandbox, hidesProxy) => {
  await install('codex', 'Fine.')
  const driver = createCodexDriver({ binary: join(root, 'bin/codex'), env: { PATH: process.env.PATH, PULLD_OUTER_SANDBOX: outerSandbox } })
  const setting = `shell_environment_policy.exclude=${JSON.stringify(['CODEX_API_KEY', 'OPENAI_API_KEY', ...(hidesProxy ? ['*_PROXY'] : [])])}`
  const first = (await run(driver, trustTier)).start.args
  expect(first[first.indexOf(setting) - 1]).toBe('-c')
  const resumed = (await run({ ...driver, run: ctx => driver.resume(ctx, 'c', { round: 1, passed: false, outputTail: 'Failed.' }) }, trustTier)).start.args
  expect(resumed.slice(0, 2)).toEqual(['exec', 'resume'])
  expect(resumed[resumed.indexOf(setting) - 1]).toBe('-c')
})
