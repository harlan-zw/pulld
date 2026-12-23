import type { Finding } from './findings.ts'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanGit } from './cases.ts'
import { parseWrittenReview, shownFindings } from './findings.ts'
import { holdsLogin, sandboxCommand, WORK_REPO } from './sandbox.ts'

export const ARMS = ['published', 'checkout', 'code-review', 'plain'] as const
export type Arm = typeof ARMS[number]
export type Effort = 'low' | 'medium' | 'high'

/** The released build that this checkout must beat. */
export const PUBLISHED_VERSION = '0.27.1'
const TIMEOUT_MS = 25 * 60_000
const TIERS: Record<Effort, string> = { low: 'fast', medium: 'standard', high: 'flagship' }
// Two commands are left out on purpose. `git grep -O` starts any program, and `git blame -S` prints any file.
export const READ_ONLY_COMMANDS = ['diff', 'log', 'show', 'status', 'merge-base', 'rev-parse', 'ls-files'].flatMap(name => [`Bash(git ${name}:*)`, `Bash(git -C ${WORK_REPO} ${name}:*)`])
// These options read a file outside the repository, write one, or start a program.
const REFUSED = ['--no-index', '--contents', '--output', '--ext-diff', '--textconv', '--open-files-in-pager', '.credentials', '/proc/'].map(text => `Bash(*${text}*)`)
const PROMPTS = {
  'code-review': (effort: Effort) => `/code-review ${effort} main...HEAD`,
  'plain': () => 'Review the diff `git diff main...HEAD` for bugs. For each problem give the file, line and a short explanation.',
}

export interface RunSetup {
  model: string
  effort: Effort
  /** The release, or the commit of this checkout. Empty for a reviewer that is not Pulldemon. */
  build: string
}

export interface ArmResult extends RunSetup {
  arm: Arm
  /** `unread` means that it printed text, but no problem could be read from it. That is not a clean result. */
  status: 'finished' | 'unread' | 'failed' | 'limit'
  detail?: string
  findings: Finding[]
  /** How many times an agent provider was started. */
  starts: number
  ms: number
  costUsd: number | null
  inputTokens: number
  outputTokens: number
}

type Parsed = Omit<ArmResult, 'arm' | 'ms' | keyof RunSetup>
const NOTHING = { findings: [], costUsd: null, inputTokens: 0, outputTokens: 0 }

/** A killed run can end in half a line. */
function readEvent(line: string): Record<string, any> | undefined {
  try {
    return line.startsWith('{') ? JSON.parse(line) as Record<string, any> : undefined
  }
  catch {
    return undefined
  }
}

function planNotice(event: Record<string, any> | undefined): string | undefined {
  if (event?.type === 'rate_limit_event' && event.rate_limit_info?.status !== 'allowed')
    return `Plan limit notice: ${event.rate_limit_info?.status} (${event.rate_limit_info?.rateLimitType}).`
  return event?.type === 'assistant' && event.error === 'rate_limit' ? 'Plan limit reached.' : undefined
}

export function readClaudeOutput(raw: string): Parsed {
  let limit: string | undefined
  let final: Record<string, any> | undefined
  for (const line of raw.split('\n')) {
    const event = readEvent(line)
    limit = planNotice(event) ?? limit
    if (event?.type === 'result')
      final = event
  }
  const usage = Object.values((final?.modelUsage ?? {}) as Record<string, Record<string, number>>)
  const sum = (...keys: string[]) => usage.reduce((total, model) => total + keys.reduce((part, key) => part + (model[key] ?? 0), 0), 0)
  const parsed = {
    starts: 1,
    costUsd: typeof final?.total_cost_usd === 'number' ? final.total_cost_usd : null,
    inputTokens: sum('inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens'),
    outputTokens: sum('outputTokens'),
  }
  if (limit)
    return { ...parsed, status: 'limit', detail: limit, findings: [] }
  if (!final || final.is_error || typeof final.result !== 'string')
    return { ...parsed, status: 'failed', detail: String(final?.result ?? 'No result.').slice(0, 300), findings: [] }
  const findings = parseWrittenReview(final.result)
  // A reviewer that was refused a command and then shows nothing did not finish. It is not a clean result.
  if (findings.length === 0 && final.permission_denials?.length)
    return { ...parsed, status: 'failed', detail: `Refused a command, then showed nothing: ${JSON.stringify(final.permission_denials[0].tool_input).slice(0, 200)}`, findings }
  return { ...parsed, status: findings.length ? 'finished' : 'unread', ...(findings.length ? {} : { detail: 'Could not read a problem from its text. Read the raw output.' }), findings }
}

export function readPulldemonOutput(raw: string): Parsed {
  const output = readEvent(raw.slice(Math.max(0, raw.lastIndexOf('\n{"result":') + 1)).trim())
  if (!output?.result)
    return { ...NOTHING, starts: 0, status: 'failed', detail: raw.slice(-300) || 'No result.' }
  const { result, turns, events = [] } = output as { result: Record<string, any>, turns: { result: Record<string, any> }[], events?: string[] }
  const notice = events.map(line => planNotice(readEvent(line))).find(Boolean)
  const usage = result.value?.usage ?? result.error?.usage
  const parsed = { starts: turns.length, costUsd: usage?.costUsd ?? null, inputTokens: usage?.inputTokens ?? 0, outputTokens: usage?.outputTokens ?? 0, findings: [] }
  if (notice || result.error?._tag === 'Capacity' || turns.some(turn => turn.result.error?._tag === 'Capacity'))
    return { ...parsed, status: 'limit', detail: notice ?? 'Plan limit reached.' }
  return result._tag === 'Err'
    ? { ...parsed, status: 'failed', detail: String(result.error.message) }
    : { ...parsed, status: 'finished', findings: shownFindings(result.value.findings) }
}

function publishedPackage(workDir: string): string {
  const dir = join(workDir, `pulldemon-${PUBLISHED_VERSION}`)
  if (!existsSync(join(dir, 'node_modules', 'pulldemon'))) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}\n')
    const installed = spawnSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', `pulldemon@${PUBLISHED_VERSION}`], { cwd: dir, encoding: 'utf8' })
    if (installed.status !== 0)
      throw new Error(`Cannot install pulldemon@${PUBLISHED_VERSION}: ${installed.stderr}`)
  }
  return dir
}

export function armCommand(arm: Arm, repo: string, options: { workDir: string, model: string, effort: Effort }) {
  if (arm === 'code-review' || arm === 'plain') {
    return sandboxCommand({ repo, pinGit: true }, ['claude', '-p', PROMPTS[arm](options.effort), '--model', options.model, '--effort', options.effort, '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--allowedTools', ['Read', 'Grep', 'Glob', 'Agent', 'Task', 'Skill', ...READ_ONLY_COMMANDS].join(','), '--disallowedTools', ['Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Read(~/.claude/**)', ...REFUSED].join(',')])
  }
  const lib = fileURLToPath(new URL('.', import.meta.url))
  const root = arm === 'published' ? publishedPackage(options.workDir) : fileURLToPath(new URL('../..', import.meta.url))
  const [index, drivers] = arm === 'published'
    ? ['node_modules/pulldemon/dist/index.mjs', 'node_modules/pulldemon/dist/drivers/index.mjs']
    : ['src/index.ts', 'src/drivers/index.ts']
  return sandboxCommand({ repo, mounts: [{ host: root, guest: '/work/pulldemon' }, { host: lib, guest: '/work/lib' }] }, ['node', '/work/lib/pulldemon-child.mjs', `/work/pulldemon/${index}`, `/work/pulldemon/${drivers}`, options.model, TIERS[options.effort]])
}

/** Names the build that an arm would run now, so that an old result is never mistaken for a new one. */
export function buildOf(arm: Arm): string {
  if (arm === 'published')
    return PUBLISHED_VERSION
  if (arm !== 'checkout')
    return ''
  const root = fileURLToPath(new URL('../..', import.meta.url))
  return `${cleanGit(root, 'rev-parse', '--short', 'HEAD').trim()}${cleanGit(root, 'status', '--porcelain', '--', 'src').trim() ? ' with edits' : ''}`
}

/** Runs one arm on one checkout and saves everything it printed to `<out>.raw` before reading it. */
export async function runArm(arm: Arm, repo: string, out: string, options: RunSetup & { workDir: string }): Promise<ArmResult> {
  const { command, args, env } = armCommand(arm, repo, options)
  const started = Date.now()
  const { raw, errors, timedOut } = await new Promise<{ raw: string, errors: string, timedOut: boolean }>((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    const chunks: Buffer[] = []
    const errorChunks: Buffer[] = []
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, TIMEOUT_MS)
    child.stdout.on('data', chunk => chunks.push(chunk))
    child.stderr.on('data', chunk => errorChunks.push(chunk))
    child.on('error', reject)
    child.on('close', () => {
      clearTimeout(timer)
      resolve({ raw: Buffer.concat(chunks).toString('utf8'), errors: Buffer.concat(errorChunks).toString('utf8'), timedOut })
    })
  })
  const ms = Date.now() - started
  if (holdsLogin(raw + errors))
    throw new Error(`${arm} printed a part of your login. Nothing was saved. Do not run this case again.`)
  writeFileSync(`${out}.raw`, raw)
  writeFileSync(`${out}.err`, errors)
  const parsed = arm === 'code-review' || arm === 'plain' ? readClaudeOutput(raw) : readPulldemonOutput(raw)
  const result: ArmResult = {
    arm,
    model: options.model,
    effort: options.effort,
    build: options.build,
    ms,
    ...parsed,
    ...(timedOut ? { status: 'failed', detail: 'Timed out after 25 minutes.' } : {}),
    ...(parsed.status === 'failed' && errors ? { detail: `${parsed.detail ?? ''} ${errors.slice(-300)}`.trim() } : {}),
  }
  writeFileSync(`${out}.json`, `${JSON.stringify(result, null, 1)}\n`)
  return result
}
