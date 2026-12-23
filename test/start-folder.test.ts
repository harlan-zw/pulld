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
async function install(name: string, answer: string): Promise<void> {
  const review = `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [{ type: 'comment', target: 'issue', number: 1, body: answer }] })}\n\`\`\``
  const events = {
    agy: [{ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: review } }],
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

async function run(driver: AgentDriver, trustTier: TrustTier): Promise<{ start: Start, body: string | undefined }> {
  const ctx: DriverRunContext = {
    job: { id: 'j', repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), issueNumber: 1 }, trigger: 'issue_opened', trustTier, backend: 'auto', prompt: 'Triage.', allowedOutputs: ['comment'], limits: { timeoutSec: 20 } },
    trustTier,
    round: 1,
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
  ['agy', createAgyDriver],
  ['opencode', createOpenCodeDriver],
] as const)('%s on an untrusted job', (name, createDriver) => {
  const driver = (): AgentDriver => createDriver({ binary: join(root, 'bin', name) })

  it('starts in an empty folder and says where the project is', async () => {
    await install(name, 'Fine.')
    const { start } = await run(driver(), 'untrusted')
    expect(start.cwd).not.toBe(sandbox.workspaceDir)
    expect(start.cwd.startsWith(sandbox.workspaceDir)).toBe(false)
    expect(await readdir(start.cwd)).toEqual([])
    expect(start.prompt).toContain(sandbox.workspaceDir)
  })

  it('starts there inside a sandbox command too', async () => {
    await install(name, 'Fine.')
    // Bubblewrap and Docker both enter the project before they start the command.
    sandbox.wrapCommand = (command, args, env) => ({ command: 'sh', args: ['-c', 'cd "$1" && shift && exec "$@"', 'sh', sandbox.workspaceDir, command, ...args], env })
    const { start } = await run(driver(), 'untrusted')
    expect(await readdir(start.cwd)).toEqual([])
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
  // OpenCode uses the last rule that matches.
  expect(Object.entries(JSON.parse(start.env.OPENCODE_CONFIG_CONTENT!).permission.external_directory)).toEqual([
    ['*', 'deny'],
    [sandbox.workspaceDir, 'allow'],
    [`${sandbox.workspaceDir}/*`, 'allow'],
  ])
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
    `projects.${JSON.stringify(sandbox.workspaceDir)}.trust_level="untrusted"`,
  ]
  for (const setting of switches)
    expect(untrusted[untrusted.indexOf(setting) - 1]).toBe('-c')
  expect(untrusted).toContain('--ignore-rules')
  expect(untrusted.at(-1)).toBe('-')

  const trusted = (await run(driver, 'trusted')).start.args
  expect(trusted.filter(arg => switches.includes(arg) || arg === '--ignore-rules')).toEqual([])
})
