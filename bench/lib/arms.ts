import type { Finding } from './findings.ts'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWrittenReview, shownFindings } from './findings.ts'
import { sandboxCommand, WORK_REPO } from './sandbox.ts'

export const ARMS = ['published', 'checkout', 'checkout-prompt', 'code-review', 'plain'] as const
export type Arm = typeof ARMS[number]
export type Effort = 'low' | 'medium' | 'high'

/** The released build that this checkout must beat. */
export const PUBLISHED_VERSION = '0.27.1'
const TIMEOUT_MS = 25 * 60_000
const TIERS: Record<Effort, string> = { low: 'fast', medium: 'standard', high: 'flagship' }
const READ_ONLY_GIT = ['diff', 'log', 'show', 'status', 'merge-base', 'rev-parse', 'blame', 'grep', 'ls-files'].flatMap(name => [`Bash(git ${name}:*)`, `Bash(git -C ${WORK_REPO} ${name}:*)`])
const PROMPTS = {
  'code-review': (effort: Effort) => `/code-review ${effort} main...HEAD`,
  'plain': () => 'Review the diff `git diff main...HEAD` for bugs. For each problem give the file, line and a short explanation.',
}

export interface ArmResult {
  arm: Arm
  status: 'finished' | 'failed' | 'limit'
  detail?: string
  findings: Finding[]
  /** How many times an agent provider was started. */
  starts: number
  ms: number
  costUsd: number | null
  inputTokens: number
  outputTokens: number
}

type Parsed = Omit<ArmResult, 'arm' | 'ms'>
const NOTHING = { findings: [], costUsd: null, inputTokens: 0, outputTokens: 0 }
const LIMIT = /(?:hit|reached|exceeded) (?:your|its|the) .{0,40}limit|usage limit/i

export function readClaudeOutput(raw: string): Parsed {
  let limit: string | undefined
  let final: Record<string, any> | undefined
  for (const line of raw.split('\n').filter(text => text.startsWith('{'))) {
    const event = JSON.parse(line) as Record<string, any>
    if (event.type === 'rate_limit_event' && event.rate_limit_info?.status !== 'allowed')
      limit = `Plan limit notice: ${event.rate_limit_info?.status} (${event.rate_limit_info?.rateLimitType}).`
    if (event.type === 'assistant' && event.error === 'rate_limit')
      limit = 'Plan limit reached.'
    if (event.type === 'result')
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
  return { ...parsed, status: 'finished', findings }
}

export function readPulldemonOutput(raw: string): Parsed {
  const at = raw.indexOf('{"result":')
  if (at < 0)
    return { ...NOTHING, starts: 0, status: 'failed', detail: raw.slice(-300) || 'No result.' }
  const { result, turns } = JSON.parse(raw.slice(at)) as { result: Record<string, any>, turns: { result: Record<string, any> }[] }
  if (result._tag === 'Err') {
    const detail = String(result.error.message)
    return { ...NOTHING, starts: turns.length, status: result.error._tag === 'Capacity' || LIMIT.test(detail) ? 'limit' : 'failed', detail }
  }
  const limited = turns.some(turn => turn.result.error?._tag === 'Capacity')
  return {
    starts: turns.length,
    status: limited ? 'limit' : 'finished',
    findings: shownFindings(result.value.findings),
    costUsd: result.value.usage?.costUsd ?? null,
    inputTokens: result.value.usage?.inputTokens ?? 0,
    outputTokens: result.value.usage?.outputTokens ?? 0,
  }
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

function armCommand(arm: Arm, repo: string, options: { workDir: string, model: string, effort: Effort }) {
  if (arm === 'code-review' || arm === 'plain') {
    return sandboxCommand({ repo }, ['claude', '-p', PROMPTS[arm](options.effort), '--model', options.model, '--effort', options.effort, '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--allowedTools', ['Read', 'Grep', 'Glob', 'Agent', 'Task', 'Skill', ...READ_ONLY_GIT].join(','), '--disallowedTools', 'Edit,Write,NotebookEdit,WebFetch,WebSearch,Read(~/.claude/.credentials.json)'])
  }
  const lib = fileURLToPath(new URL('.', import.meta.url))
  const root = arm === 'published' ? publishedPackage(options.workDir) : fileURLToPath(new URL('../..', import.meta.url))
  const [index, drivers] = arm === 'published'
    ? ['node_modules/pulldemon/dist/index.mjs', 'node_modules/pulldemon/dist/drivers/index.mjs']
    : ['src/index.ts', 'src/drivers/index.ts']
  return sandboxCommand({ repo, mounts: [{ host: root, guest: '/work/pulldemon' }, { host: lib, guest: '/work/lib' }] }, ['node', '/work/lib/pulldemon-child.mjs', `/work/pulldemon/${index}`, `/work/pulldemon/${drivers}`, options.model, TIERS[options.effort], ...(arm === 'checkout-prompt' ? ['prompt-only'] : [])])
}

/** Runs one arm on one checkout and saves everything it printed to `<out>.raw` before reading it. */
export async function runArm(arm: Arm, repo: string, out: string, options: { workDir: string, model: string, effort: Effort }): Promise<ArmResult> {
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
  writeFileSync(`${out}.raw`, raw)
  writeFileSync(`${out}.err`, errors)
  const parsed = arm === 'code-review' || arm === 'plain' ? readClaudeOutput(raw) : readPulldemonOutput(raw)
  const result: ArmResult = {
    arm,
    ms,
    ...parsed,
    ...(timedOut ? { status: 'failed', detail: 'Timed out after 25 minutes.' } : {}),
    ...(parsed.status === 'failed' && errors ? { detail: `${parsed.detail ?? ''} ${errors.slice(-300)}`.trim() } : {}),
  }
  writeFileSync(`${out}.json`, `${JSON.stringify(result, null, 1)}\n`)
  return result
}
