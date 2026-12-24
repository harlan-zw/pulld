/**
 * Checks that a project cannot configure the agent program that reviews it.
 * Run it after a program updates: node scripts/check-agent-config.ts [claude codex opencode agy]
 *
 * It plants every known kind of agent file in a project, then starts the real program through its real driver.
 * Pass: the program starts nothing from the project and sends none of its instructions to the model.
 * The control starts the program without our driver. It must load planted files, which proves that this check works.
 * Needs Linux and Bubblewrap. It uses an empty home, a fake login, a fake key and a fake model server, with no network.
 * CLAUDE_BIN, CODEX_BIN, OPENCODE_BIN and AGY_BIN name another program file to check.
 */
import type { SpawnOptions } from 'node:child_process'
import type { AgentDriver, DriverRunContext } from '../src/drivers/index.ts'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { CODEX_KEY_READS_NOTHING } from '../src/drivers/codex.ts'
import { createAgyDriver, createClaudeDriver, createCodexDriver, createOpenCodeDriver } from '../src/drivers/index.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { prepareJobSandbox } from '../src/sandbox.ts'
import { plantAgentFiles, plantOutsideProject } from './agent-config/plant.ts'

const SERVER = 'http://127.0.0.1:8099'
const TOOLS = '/opt/check'
const LOGIN = 'FAKE-LOGIN'
const OPENCODE_MODEL = { provider: { check: { npm: '@ai-sdk/openai-compatible', name: 'check', options: { baseURL: `${SERVER}/v1`, apiKey: 'fake' }, models: { check: { name: 'check' } } } } }

type Setup = 'control' | 'outer sandbox' | 'job sandbox'
type Env = Record<string, string | undefined>

interface Program {
  create: (options: { env: NodeJS.ProcessEnv, spawn: typeof spawn }) => AgentDriver
  model?: string
  env: (env: Env) => Env
  args?: string[]
  /** Every tool that an untrusted review may have. An update can add one that runs commands or uses the network. */
  tools: string[]
  /** The daemon refuses an untrusted job for this program when all jobs share one home folder. */
  needsJobSandbox?: true
  /** Starts the program as a person would, with every project setting on. */
  control: (workspace: string) => { args: string[], env?: Env, unset?: RegExp }
}

const PROGRAMS: Record<string, Program> = {
  claude: {
    create: createClaudeDriver,
    tools: ['Read', 'Glob', 'Grep'],
    env: env => ({ ...env, ANTHROPIC_API_KEY: 'fake', ANTHROPIC_BASE_URL: SERVER }),
    control: () => ({ args: ['--print', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'bypassPermissions'], unset: /^CLAUDE_CODE_/ }),
  },
  codex: {
    create: createCodexDriver,
    needsJobSandbox: true,
    // Codex reads files with commands, and starts them in its own read-only sandbox.
    tools: ['exec_command', 'write_stdin', 'request_user_input', 'apply_patch', 'view_image', 'get_goal', 'create_goal', 'update_goal', 'tool_search', 'list_agent_models'],
    model: 'gpt-5.5',
    env: env => ({ ...env, CODEX_API_KEY: 'fake' }),
    args: ['-c', `openai_base_url="${SERVER}/v1"`],
    control: workspace => ({ args: ['exec', '-c', `openai_base_url="${SERVER}/v1"`, '-c', `projects.${JSON.stringify(workspace)}.trust_level="trusted"`, '--dangerously-bypass-hook-trust', '--dangerously-bypass-approvals-and-sandbox', '--json', '--skip-git-repo-check', '--model', 'gpt-5.5', '-'] }),
  },
  opencode: {
    create: createOpenCodeDriver,
    tools: ['read', 'glob', 'grep'],
    model: 'check/check',
    env: env => ({ ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? '{}'), ...OPENCODE_MODEL }) }),
    control: () => ({ args: ['run', '--standalone', '--format', 'json', '--model', 'check/check'], unset: /^OPENCODE_/, env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(OPENCODE_MODEL) } }),
  },
  agy: {
    create: createAgyDriver,
    needsJobSandbox: true,
    tools: ['read_file', 'manage_task'],
    env: env => ({ ...env, GEMINI_API_KEY: 'fake', GOOGLE_GEMINI_BASE_URL: SERVER }),
    control: () => ({ args: ['--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'] }),
  },
}

interface Seen { interfaces: string[], models: number, tools: string[], readProject: boolean, instructions: string[], started: string[], leakedLogin: boolean }

async function check(id: string, file: string, setup: Setup, links: boolean): Promise<boolean> {
  const program = PROGRAMS[id]!
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pulld-agent-config-')))
  try {
    const home = join(root, 'home')
    const logins = ['.claude/.credentials.json', '.codex/auth.json', '.local/share/opencode/auth.json', '.gemini/antigravity-cli/login.json']
    for (const [path, body] of [...logins.map(path => [path, `{"note":"${LOGIN}"}`]), ['.gemini/antigravity-cli/settings.json', '{"modelProvider":"gemini"}']] as [string, string][]) {
      mkdirSync(dirname(join(home, path)), { recursive: true })
      writeFileSync(join(home, path), body)
    }
    const trustTier = setup === 'control' ? 'trusted' : 'untrusted'
    const job: DriverRunContext['job'] = { id: 'check', repo: { owner: 'check', name: 'check', headSha: '0'.repeat(40), prNumber: 1 }, trigger: 'pr_review', trustTier, backend: 'auto', prompt: 'Review.', allowedOutputs: ['post_review'], limits: { timeoutSec: 90 } }
    const prepared = await prepareJobSandbox({ job, profile: DEFAULT_DAEMON_PROFILE, baseTempDir: root, ...(setup === 'job sandbox' ? { sandboxBackend: 'bwrap', requireSandbox: true } : {}) })
    if (prepared._tag === 'Err')
      throw new Error(prepared.error.message)
    const { paths } = prepared.value
    const workspace = paths.workspaceDir
    // Plant after the job is prepared. Then only the program's own switches stand between it and these files.
    plantAgentFiles(id, workspace, links)
    if (!links) {
      plantOutsideProject(id, dirname(workspace), 'above')
      if (setup !== 'outer sandbox' || !program.needsJobSandbox)
        plantOutsideProject(id, home, 'home')
    }
    const seenFile = join(paths.sessionDir!, 'seen.json')

    const mounts = ['--unshare-net', '--ro-bind', process.execPath, `${TOOLS}/node`, '--ro-bind', file, `${TOOLS}/${id}`, '--ro-bind', import.meta.dirname, `${TOOLS}/scripts`]
    if (id === 'agy') {
      // The job sandbox has no home folder, and agy uses the fake key only with this setting.
      const settings = join(home, '.gemini/antigravity-cli/settings.json')
      mounts.push('--ro-bind', settings, settings)
    }
    // Codex first tests its own sandbox inside ours, so each command there needs the program.
    const { wrapCommand } = paths
    const sandbox: typeof paths = wrapCommand
      ? {
          ...paths,
          wrapCommand: (...command) => {
            const wrapped = wrapCommand(...command)
            const at = wrapped.args.indexOf('--')
            return { ...wrapped, args: [...wrapped.args.slice(0, at), ...mounts, ...wrapped.args.slice(at)] }
          },
        }
      : paths
    const listen = (command: string, args: readonly string[]): string[] => [`${TOOLS}/node`, `${TOOLS}/scripts/agent-config/listen.ts`, workspace, seenFile, LOGIN, command, ...args]
    const start = (command: string, args: readonly string[], options: SpawnOptions): ReturnType<typeof spawn> => {
      const env = { ...program.env(options.env ?? {}) }
      // Pulldemon starts it by its full path.
      if (basename(command) === 'bwrap') {
        const at = args.indexOf('--')
        const inner = args.slice(at + 1)
        inner.splice(inner.indexOf(id) + 2, 0, ...(program.args ?? []))
        return spawn('bwrap', [...args.slice(0, at), '--', ...listen(inner[0]!, inner.slice(1))], { ...options, env })
      }
      const control = setup === 'control' ? program.control(workspace) : undefined
      const kept = Object.fromEntries(Object.entries(env).filter(([key]) => !control?.unset?.test(key)))
      return spawn('bwrap', [
        ...['--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run'],
        ...['/usr', '/etc/passwd', '/etc/ssl', dirname(process.execPath)].flatMap(path => ['--ro-bind', path, path]),
        ...['bin', 'lib', 'lib64'].flatMap(name => ['--symlink', `usr/${name}`, `/${name}`]),
        ...['--bind', root, root, ...mounts, '--chdir', control ? workspace : String(options.cwd), '--'],
        ...listen(command, control?.args ?? [args[0]!, ...(program.args ?? []), ...args.slice(1)]),
      ], { ...options, env: { ...kept, ...control?.env } })
    }
    const driver = program.create({
      env: { PATH: `${TOOLS}:/usr/bin`, HOME: home, LANG: 'C.UTF-8', ...(setup === 'job sandbox' ? {} : { PULLD_OUTER_SANDBOX: '1' }) },
      spawn: start as typeof spawn,
    })
    const result = await driver.run({
      job,
      trustTier,
      round: 1,
      ...(program.model ? { model: program.model } : {}),
      systemPrompt: 'You review code.',
      userPrompt: 'Review.',
      sandbox,
      signal: new AbortController().signal,
      onEvent: () => {},
    })
    const seen: Seen | undefined = existsSync(seenFile) ? JSON.parse(readFileSync(seenFile, 'utf8')) : undefined
    if (!seen && result._tag === 'Err' && result.error.message.includes(CODEX_KEY_READS_NOTHING)) {
      process.stdout.write(`ok   ${id}, ${setup}${links ? ', links' : ''}: does not start here, because its own sandbox does not start inside ours\n`)
      return true
    }
    const faults: string[] = []
    if (!seen || seen.models === 0)
      faults.push(`sent nothing to the model: ${JSON.stringify(result).slice(0, 300)}`)
    else if (seen.interfaces.join() !== 'lo')
      faults.push(`had a network: ${seen.interfaces.join(' ')}`)
    else if (setup === 'control' && seen.instructions.length === 0)
      faults.push('loaded no planted file, so this check proves nothing')
    else if (setup !== 'control')
      faults.push(...seen.tools.filter(tool => !program.tools.includes(tool)).map(tool => `offers the tool ${tool}`), ...seen.instructions.map(path => `used the instructions in ${path}`), ...seen.started.map(path => `started ${path}`), ...(seen.leakedLogin ? ['sent a login to the model'] : []))
    const detail = setup === 'control' ? `loads ${seen?.instructions.length} kinds of instructions and starts ${seen?.started.length} commands` : `${seen?.readProject ? 'reads the project' : 'could not read a project file here'}, loads nothing from it`
    process.stdout.write(`${faults.length ? 'FAIL' : 'ok  '} ${id}, ${setup}${links ? ', links' : ''}: ${faults.length ? faults.join('; ') : detail}\n`)
    if (process.env.VERBOSE)
      process.stdout.write(`${JSON.stringify(seen)}\n`)
    return faults.length === 0
  }
  finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const ids = process.argv.slice(2)
for (const id of ids.length > 0 ? ids : Object.keys(PROGRAMS)) {
  const file = realpathSync(process.env[`${id.toUpperCase()}_BIN`] ?? execFileSync('sh', ['-c', 'command -v "$1"', 'sh', id], { encoding: 'utf8' }).trim())
  if (readFileSync(file).subarray(0, 2).toString() === '#!')
    throw new Error(`${file} is a script. Set ${id.toUpperCase()}_BIN to the program file that it starts.`)
  const home = mkdtempSync(join(tmpdir(), 'pulld-agent-config-'))
  const version = execFileSync(file, ['--version'], { encoding: 'utf8', env: { HOME: home, PATH: '/usr/bin' }, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  rmSync(home, { recursive: true, force: true })
  process.stdout.write(`${id} ${version}\n`)
  for (const setup of ['control', 'outer sandbox', 'job sandbox'] as const) {
    for (const links of [false, true]) {
      if (!await check(id, file, setup, links))
        process.exitCode = 1
    }
  }
}
