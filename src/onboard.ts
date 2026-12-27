import type { CostlyFiles, CostlyGroup } from './costly-files.ts'
import type { MergeHabits } from './merge-habits.ts'
import type { PresetBucket } from './presets/policy.ts'
import type { RepoPulldConfig } from './repo-policy.ts'
import type { Result, TaskFailure } from './types.ts'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { findCostlyFiles, formatCostlyFiles, formatSensitivePaths, listTrackedFiles } from './costly-files.ts'
import { loadE2eeKeyPair, parseE2eePublicKey, resolveDefaultE2eeKeyPath } from './crypto.ts'
import { githubId, parseRepositoryName } from './github-auth.ts'
import { formatMergeHabits } from './merge-habits.ts'
import { isPresetBucket } from './presets/policy.ts'
import { DEFAULT_PUBLIC_RELAY_URL } from './public-relay.ts'
import { loadRepoPulldConfig, parseRepoPulldConfigYaml } from './repo-policy.ts'
import { err, isPlainObject, ok } from './types.ts'

const MAX_ONBOARD_URL_CHARS = 2048
const MAX_EXEC_CAPTURE_CHARS = 64 * 1024
const ONBOARD_EXEC_TIMEOUT_MS = 30_000
const VALID_ONBOARD_POOL_PATTERN = /^[\w.-]{1,64}$/

export const BUILTIN_ONBOARD_MONITORS = [
  'ci-review',
  'dependency-updates',
  'eval-review',
  'security-audit',
] as const

export type BuiltinOnboardMonitor = (typeof BUILTIN_ONBOARD_MONITORS)[number]

const VALID_ONBOARD_MONITOR_SET: ReadonlySet<string> = new Set(BUILTIN_ONBOARD_MONITORS)

export function isBuiltinOnboardMonitor(value: string): value is BuiltinOnboardMonitor {
  return VALID_ONBOARD_MONITOR_SET.has(value)
}

export function normalizeOnboardMonitors(
  monitors: readonly string[] | undefined,
): Result<BuiltinOnboardMonitor[] | undefined, TaskFailure> {
  if (monitors === undefined)
    return ok(undefined)
  const normalized: BuiltinOnboardMonitor[] = []
  for (const raw of monitors) {
    const item = raw.trim().toLowerCase()
    if (!item)
      continue
    if (!isBuiltinOnboardMonitor(item)) {
      return err({
        _tag: 'Configuration',
        message: `Unsupported monitor "${raw}". Expected one of: ${BUILTIN_ONBOARD_MONITORS.join(', ')}.`,
      })
    }
    if (!normalized.includes(item))
      normalized.push(item)
  }
  return ok(normalized)
}

export interface OnboardExecOptions {
  input?: string
  cwd?: string
  /** How much of stdout to keep. A large diff needs more than the default. */
  maxOutputChars?: number
  /** Stops the program after this time. */
  timeoutMs?: number
}

export interface OnboardExecResult {
  exitCode: number
  stdout: string
  stderr: string
}

export type OnboardExecFn = (
  command: string,
  args: readonly string[],
  options?: OnboardExecOptions,
) => Promise<OnboardExecResult>

export type OnboardReadFileFn = (filePath: string) => Promise<string>

export interface OnboardPlannedVariable {
  name: string
  value: string
}

export interface OnboardPlannedSecret {
  name: string
  sourceFile: string
}

export interface OnboardPlannedFile {
  relativePath: string
  content: string
}

/** The careful answer is the default. It never removes a protection. */
export interface SetupQuestion {
  question: string
  careful: 'yes' | 'no'
}

export interface OnboardRepoOptions {
  repo: string
  relayUrl: string
  reviewOnly?: boolean
  publicKey?: string
  env?: NodeJS.ProcessEnv
  appId?: string | number
  botHandle?: string
  appPrivateKeyFile?: string
  githubTokenFile?: string
  aiPolicyUrl?: string
  preset?: PresetBucket | string
  monitors?: readonly string[]
  pool?: string
  prConformance?: boolean
  forkCommands?: boolean
  /** A clear yes to the costly files that setup finds in `dir`. */
  markSensitive?: boolean
  /** Shows what setup found on one screen, then asks. Leave it out when nobody can answer. Undefined stops the setup. */
  confirm?: (screen: string, questions: readonly SetupQuestion[]) => Promise<boolean[] | undefined>
  /** Reads how the repository merges. Setup calls it only when a person can answer. */
  readHabits?: () => Promise<MergeHabits>
  varsOnly?: boolean
  dir?: string
  force?: boolean
  dryRun?: boolean
  cwd?: string
  exec?: OnboardExecFn
  readFile?: OnboardReadFileFn
}

export interface OnboardRepoResult {
  repo: string
  reviewOnly?: true
  action: 'applied' | 'dry_run'
  variables: OnboardPlannedVariable[]
  secrets: OnboardPlannedSecret[]
  plannedFiles: OnboardPlannedFile[]
  /** Missing when setup has no folder to read. */
  costlyFiles?: CostlyFiles
  mergeHabits?: MergeHabits
  /** A person saw the findings before they answered. */
  asked?: true
  writtenFiles: string[]
  skippedFiles: string[]
}

export function buildWorkflowTemplate(): string {
  return `# Zero-touch Pulld workflow.
# Set PULLD_RELAY_URL once as an organization or repository variable.
# Customize review behavior in .pulld.yaml without editing this file.

name: Pull requests

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, closed]
  issue_comment:
    types: [created, edited]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, labeled]
  check_run:
    types: [rerequested]

concurrency:
  group: pulld-\${{ github.event_name }}-\${{ github.event_name == 'pull_request' && (github.event.pull_request.number || github.ref) || github.run_id }}
  cancel-in-progress: \${{ github.event_name == 'pull_request' }}

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  checks: read
  statuses: read

jobs:
  pulld:
    name: review
    if: >-
      (github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository &&
       ((github.event.action != 'closed' && !github.event.pull_request.draft &&
         github.event.pull_request.user.type != 'Bot' && !endsWith(github.event.pull_request.user.login, '[bot]')) ||
        (github.event.action == 'closed' && github.event.pull_request.merged == true)))) &&
      (github.event_name != 'issue_comment' || (github.event.sender.type == 'User' && ((github.event.action == 'created' && !contains(github.event.comment.body || '', '<!-- pulld:') && (contains(github.event.comment.body || '', '@pulld') || (vars.PULLD_BOT_HANDLE != '' && contains(github.event.comment.body || '', format('@{0}', vars.PULLD_BOT_HANDLE))) || (vars.PULLD_BOT_HANDLE == '' && vars.PULLD_APP_ID != '' && contains(github.event.comment.body || '', '@')))) || (github.event.action == 'edited' && contains(github.event.comment.body || '', '<!-- pulld:action:') && contains(github.event.changes.body.from || '', '<!-- pulld:action:') && contains(github.event.comment.body || '', '[x]'))))) &&
      (github.event_name != 'pull_request_review_comment' || (github.event.sender.type == 'User' && github.event.action == 'created' && contains(fromJSON('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association) && (github.event.comment.in_reply_to_id != null || contains(github.event.comment.body || '', '@pulld') || (vars.PULLD_BOT_HANDLE != '' && contains(github.event.comment.body || '', format('@{0}', vars.PULLD_BOT_HANDLE))) || (vars.PULLD_BOT_HANDLE == '' && vars.PULLD_APP_ID != '' && contains(github.event.comment.body || '', '@'))))) &&
      (github.event_name != 'issues' || (github.event.sender.type == 'User' && !(github.event.action == 'opened' && github.event.issue.user.type == 'Bot') && !contains(github.event.issue.body || '', '<!-- pulld:state:') && (github.event.action == 'opened' || (github.event.action == 'labeled' && (github.event.label.name == 'pulld:triage' || github.event.label.name == 'pulld:implement' || github.event.label.name == 'ready'))))) &&
      (github.event_name != 'check_run' || (github.event.action == 'rerequested' && startsWith(github.event.check_run.name || '', 'pulld')))
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
      PULLD_LICENSE_KEY: \${{ secrets.PULLD_LICENSE_KEY }}
`
}

const REVIEW_ONLY_WORKFLOW = `name: Pull requests

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: pulld-review-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

permissions:
  id-token: write
  contents: read
  pull-requests: write
  checks: read
  statuses: read

jobs:
  pulld:
    if: >-
      github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft &&
      github.event.pull_request.user.type != 'Bot' && !endsWith(github.event.pull_request.user.login, '[bot]')
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    steps:
      - name: Check Pulld repository variables
        env:
          RELAY: \${{ vars.PULLD_RELAY_URL }}
          PUBLIC_KEY: \${{ vars.PULLD_PUBLIC_KEY }}
        run: |
          if [[ ! "$RELAY" =~ [^[:space:]] || ! "$PUBLIC_KEY" =~ [^[:space:]] ]]; then
            echo "::error::Set PULLD_RELAY_URL and PULLD_PUBLIC_KEY with pulld onboard --review-only."
            exit 1
          fi
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false
      - uses: harlan-zw/pulld@v0
        with:
          trust-tier: untrusted
          allowed-outputs: post_review
          relay-url: \${{ vars.PULLD_RELAY_URL }}
          encryption-public-key: \${{ vars.PULLD_PUBLIC_KEY }}
          license-key: \${{ secrets.PULLD_LICENSE_KEY }}
`

function buildCommandsWorkflowTemplate(): string {
  return `# Opt-in label-triggered fork-safe pull request review (pulld:review).
# Note: GitHub disables pull_request_target on public repositories by default unless enabled in repository/org Actions settings; otherwise label events produce startup_failure.
# Runs with zero checkout (trust-tier: untrusted, outputs clamped to post_review,comment).
# Passes only the bot identity and optional license key.

name: Pulld Commands

on:
  pull_request_target:
    types: [labeled]

concurrency:
  group: pulld-commands-\${{ github.event.pull_request.number }}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: read
  pull-requests: write
  issues: write
  checks: read
  statuses: read

jobs:
  command:
    if: github.event_name == 'pull_request_target' && github.event.pull_request.state == 'open' && github.event.label.name == 'pulld:review' && github.event.sender.type == 'User'
    uses: harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
      PULLD_LICENSE_KEY: \${{ secrets.PULLD_LICENSE_KEY }}
`
}

function buildAutomationsWorkflowTemplate(): string {
  return `# Automated maintenance workflow for a single repository.
# Reads PULLD_RELAY_URL from organization or repository variables automatically.

name: Pulld Automations

on:
  schedule:
    - cron: '0 9 * * 1'
  workflow_dispatch:
    inputs:
      routine:
        description: Automation routine to run
        required: false
        default: ci-review
        type: choice
        options:
          - ci-review
          - dependency-updates
          - stale-prs

concurrency:
  group: pulld-automations-\${{ inputs.routine || 'ci-review' }}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
  automation:
    uses: harlan-zw/pulld/.github/workflows/automations.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: \${{ secrets.PULLD_GITHUB_TOKEN }}
    with:
      routine: \${{ inputs.routine || 'ci-review' }}
      verify: pnpm test
`
}

export function buildMonitorsWorkflowTemplate(
  monitors: readonly string[],
  options?: { pool?: string },
): string {
  const normalizedRes = normalizeOnboardMonitors(monitors)
  if (normalizedRes._tag === 'Err')
    throw new Error(normalizedRes.error.message)
  const selected = normalizedRes.value ?? []
  if (selected.length === 0)
    throw new Error(`At least one monitor is required: ${BUILTIN_ONBOARD_MONITORS.join(', ')}.`)

  const pool = options?.pool?.trim() || undefined
  if (pool !== undefined && !VALID_ONBOARD_POOL_PATTERN.test(pool))
    throw new Error('Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.')

  const hasDaily = selected.includes('ci-review')
  const hasWeekly = selected.some(m => m !== 'ci-review')
  const scheduleLines: string[] = []
  if (hasDaily) {
    scheduleLines.push('    # Daily monitor check (07:00 UTC)')
    scheduleLines.push(`    - cron: '0 7 * * *'`)
  }
  if (hasWeekly) {
    scheduleLines.push('    # Weekly monitor check (Monday 09:00 UTC)')
    scheduleLines.push(`    - cron: '0 9 * * 1'`)
  }

  const dispatchOptions = ['all', ...selected].map(item => `          - ${item}`).join('\n')
  const jobBlocks = selected.map((monitor) => {
    const jobCondition = hasDaily && hasWeekly
      ? monitor === 'ci-review'
        ? `(github.event_name == 'workflow_dispatch' && (inputs.monitor == 'all' || inputs.monitor == '${monitor}')) || (github.event_name == 'schedule' && github.event.schedule == '0 7 * * *')`
        : `(github.event_name == 'workflow_dispatch' && (inputs.monitor == 'all' || inputs.monitor == '${monitor}')) || (github.event_name == 'schedule' && github.event.schedule == '0 9 * * 1')`
      : `github.event_name != 'workflow_dispatch' || inputs.monitor == 'all' || inputs.monitor == '${monitor}'`
    const withLines = [
      `      monitor: ${monitor}`,
      ...(pool ? [`      pool: ${pool}`] : []),
      `      verify: pnpm test`,
    ].join('\n')
    return `  ${monitor}:
    if: >-
      ${jobCondition}
    uses: harlan-zw/pulld/.github/workflows/monitors.yml@v0
    secrets:
      app-private-key: \${{ secrets.PULLD_APP_PRIVATE_KEY }}
      github-token: \${{ secrets.PULLD_GITHUB_TOKEN }}
    with:
${withLines}`
  }).join('\n\n')

  return `# Automated repository monitors powered by Pulld.
# Reads PULLD_RELAY_URL from organization or repository variables automatically.
# Zero-token pre-flight gates skip waking your daemon on clean runs.

name: Pulld Monitors

on:
  schedule:
${scheduleLines.join('\n')}
  workflow_dispatch:
    inputs:
      monitor:
        description: Monitor to run (all or one built-in monitor)
        required: false
        default: all
        type: choice
        options:
${dispatchOptions}

concurrency:
  group: pulld-monitors-\${{ github.event_name == 'workflow_dispatch' && (inputs.monitor || 'all') || github.event.schedule || 'schedule' }}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
${jobBlocks}
`
}

function buildMinimalPulldConfigTemplate(options: { preset: PresetBucket, prConformance: boolean }): string {
  const lines = [`preset: ${options.preset}`]
  if (options.prConformance)
    lines.push('prConformance: true')
  return `${lines.join('\n')}\n`
}

function validateHttpsUrl(raw: string, flagName: string, stripTrailingSlash = false): Result<string, TaskFailure> {
  const trimmed = raw.trim()
  // eslint-disable-next-line no-control-regex
  if (!trimmed.startsWith('https://') || trimmed.length > MAX_ONBOARD_URL_CHARS || /[\u0000-\u001F\u007F\s()[\]<>]/.test(trimmed))
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.length === 0 || parsed.username.length > 0 || parsed.password.length > 0)
    return err({ _tag: 'Configuration', message: `${flagName} must be a valid https:// URL without whitespace, brackets, parentheses, or credentials.` })
  return ok(stripTrailingSlash ? trimmed.replace(/\/+$/, '') : trimmed)
}

function scrubSecretValue(text: string, secret: string): string {
  if (!text || !secret)
    return text
  let scrubbed = text.replaceAll(secret, '[REDACTED]')
  for (const line of secret.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length >= 8 && !trimmed.startsWith('-----'))
      scrubbed = scrubbed.replaceAll(trimmed, '[REDACTED]')
  }
  return scrubbed
}

async function defaultOnboardExec(
  command: string,
  args: readonly string[],
  options: OnboardExecOptions = {},
): Promise<OnboardExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    const child = spawn(command, [...args], {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled)
        return
      settled = true
      child.kill('SIGTERM')
      rejectExec(new Error(`Command "${command}" timed out after ${ONBOARD_EXEC_TIMEOUT_MS}ms.`))
    }, ONBOARD_EXEC_TIMEOUT_MS)

    const finishResolve = (result: OnboardExecResult) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      resolveExec(result)
    }

    const finishReject = (error: unknown) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      rejectExec(error)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_EXEC_CAPTURE_CHARS)
        stdout += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stdout.length)
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_EXEC_CAPTURE_CHARS)
        stderr += chunk.slice(0, MAX_EXEC_CAPTURE_CHARS - stderr.length)
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when the child exits before consuming stdin.
    })
    child.on('error', finishReject)
    child.on('close', (code) => {
      finishResolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      })
    })
    if (options.input !== undefined)
      child.stdin.write(options.input)
    child.stdin.end()
  })
}

type OnboardPlan = Pick<OnboardRepoResult, 'variables' | 'secrets' | 'plannedFiles' | 'costlyFiles' | 'mergeHabits' | 'asked' | 'reviewOnly'>

async function reviewPublicKey(options: OnboardRepoOptions): Promise<Result<string, TaskFailure>> {
  if (options.publicKey !== undefined) {
    const key = parseE2eePublicKey(options.publicKey)
    return key._tag === 'Err' ? key : ok(options.publicKey.trim())
  }
  const existing = await loadE2eeKeyPair(resolveDefaultE2eeKeyPath(options.env))
  if (existing._tag === 'Err')
    return existing
  if (!existing.value)
    return err({ _tag: 'Configuration', message: 'Run "npx pulldemon login" first or pass your daemon public key with --public-key.' })
  return ok(existing.value.publicKey)
}

async function planReviews(options: OnboardRepoOptions, relayUrl: string): Promise<Result<OnboardPlan, TaskFailure>> {
  if (options.varsOnly || options.monitors || options.forkCommands || options.pool !== undefined)
    return err({ _tag: 'Configuration', message: '--review-only cannot use --vars-only, monitors, fork commands or a custom pool.' })
  if (options.appId !== undefined || options.botHandle !== undefined || options.githubTokenFile !== undefined || options.appPrivateKeyFile !== undefined)
    return err({ _tag: 'Configuration', message: '--review-only uses the built-in GitHub Actions token. Remove custom bot and credential options.' })
  if (options.preset !== undefined || options.prConformance || options.aiPolicyUrl !== undefined)
    return err({ _tag: 'Configuration', message: 'Remove --preset, --pr-conformance and --ai-policy-url for --review-only setup.' })
  if (options.markSensitive)
    return err({ _tag: 'Configuration', message: '--review-only writes no .pulld.yaml. Remove --mark-sensitive, then add the lines that setup prints.' })

  const key = await reviewPublicKey(options)
  if (key._tag === 'Err')
    return key
  return ok({
    reviewOnly: true,
    variables: [
      // Configure encryption before enabling dispatch through the relay.
      { name: 'PULLD_PUBLIC_KEY', value: key.value },
      { name: 'PULLD_RELAY_URL', value: relayUrl },
    ],
    secrets: [],
    plannedFiles: [{ relativePath: join('.github', 'workflows', 'pulld.yml'), content: REVIEW_ONLY_WORKFLOW }],
  })
}

async function checkPublicRelayRepo(repo: string, cwd: string, exec: OnboardExecFn): Promise<Result<void, TaskFailure>> {
  const result = await Promise.resolve().then(() =>
    exec('gh', ['repo', 'view', repo, '--json', 'nameWithOwner,visibility,isInOrganization'], { cwd }),
  ).then(ok, (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Cannot inspect ${repo} with gh. ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (result._tag === 'Err')
    return result
  if (result.value.exitCode !== 0)
    return err({ _tag: 'Permanent', message: `Cannot inspect ${repo}. Check the repository name and run "gh auth status".` })
  let metadata: unknown
  try {
    metadata = JSON.parse(result.value.stdout)
  }
  catch {
    return err({ _tag: 'Transient', message: `GitHub returned invalid repository details for ${repo}.` })
  }
  if (!isPlainObject(metadata) || typeof metadata.nameWithOwner !== 'string' || metadata.nameWithOwner.toLowerCase() !== repo.toLowerCase())
    return err({ _tag: 'Configuration', message: `GitHub did not confirm the repository name ${repo}. Check the owner and repository name.` })
  if (metadata.isInOrganization !== false || metadata.visibility !== 'PUBLIC')
    return err({ _tag: 'Configuration', message: 'For review-only setup on relay.pulld.dev, choose a personal public repository or use a self-hosted relay.' })
  return ok(undefined)
}

function validatePathArg(rawPath: string | undefined, flagName: string, cwd: string): Result<string | undefined, TaskFailure> {
  if (rawPath === undefined)
    return ok(undefined)
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0'))
    return err({ _tag: 'Configuration', message: `${flagName} must be a non-empty file path.` })
  return ok(resolve(cwd, trimmed))
}

function planWorkflows(options: OnboardRepoOptions, relayUrl: string, cwd: string): Result<OnboardPlan, TaskFailure> {
  if (options.publicKey !== undefined)
    return err({ _tag: 'Configuration', message: '--public-key requires --review-only.' })

  let normalizedAiPolicyUrl: string | undefined
  if (options.aiPolicyUrl !== undefined) {
    const policyRes = validateHttpsUrl(options.aiPolicyUrl, '--ai-policy-url', false)
    if (policyRes._tag === 'Err')
      return policyRes
    normalizedAiPolicyUrl = policyRes.value
  }

  let normalizedAppId: string | undefined
  if (options.appId !== undefined) {
    const rawAppId = String(options.appId).trim()
    if (!/^\d+$/.test(rawAppId) || !githubId(Number(rawAppId)))
      return err({ _tag: 'Configuration', message: '--app-id must be a positive integer.' })
    normalizedAppId = rawAppId
  }

  let normalizedBotHandle: string | undefined
  if (options.botHandle !== undefined) {
    const stripped = options.botHandle.trim().replace(/^@+/, '').replace(/\[bot\]$/i, '')
    if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(stripped))
      return err({ _tag: 'Configuration', message: '--bot-handle must be a valid GitHub login or app slug.' })
    normalizedBotHandle = stripped
  }

  let preset: PresetBucket = 'balanced'
  if (options.preset !== undefined) {
    const trimmedPreset = options.preset.trim()
    if (!isPresetBucket(trimmedPreset))
      return err({ _tag: 'Configuration', message: `Unsupported preset "${options.preset}". Expected one of: strict, balanced, frugal, rapid.` })
    preset = trimmedPreset
  }

  const monitorsRes = normalizeOnboardMonitors(options.monitors)
  if (monitorsRes._tag === 'Err')
    return monitorsRes
  const normalizedMonitors = monitorsRes.value

  let normalizedPool: string | undefined
  if (options.pool !== undefined) {
    const trimmedPool = options.pool.trim()
    if (trimmedPool.length > 0) {
      if (!VALID_ONBOARD_POOL_PATTERN.test(trimmedPool))
        return err({ _tag: 'Configuration', message: 'Invalid pool name. Use 1 to 64 letters, digits, dots, underscores, or hyphens.' })
      normalizedPool = trimmedPool
    }
  }

  const appPrivateKeyPath = validatePathArg(options.appPrivateKeyFile, '--app-private-key-file', cwd)
  if (appPrivateKeyPath._tag === 'Err')
    return appPrivateKeyPath
  const githubTokenPath = validatePathArg(options.githubTokenFile, '--github-token-file', cwd)
  if (githubTokenPath._tag === 'Err')
    return githubTokenPath

  const variables: OnboardPlannedVariable[] = [
    { name: 'PULLD_RELAY_URL', value: relayUrl },
  ]
  if (normalizedAppId !== undefined)
    variables.push({ name: 'PULLD_APP_ID', value: normalizedAppId })
  if (normalizedBotHandle !== undefined)
    variables.push({ name: 'PULLD_BOT_HANDLE', value: normalizedBotHandle })
  if (normalizedAiPolicyUrl !== undefined)
    variables.push({ name: 'PULLD_AI_POLICY_URL', value: normalizedAiPolicyUrl })

  const secrets: OnboardPlannedSecret[] = []
  if (appPrivateKeyPath.value !== undefined)
    secrets.push({ name: 'PULLD_APP_PRIVATE_KEY', sourceFile: appPrivateKeyPath.value })
  if (githubTokenPath.value !== undefined)
    secrets.push({ name: 'PULLD_GITHUB_TOKEN', sourceFile: githubTokenPath.value })

  const varsOnly = options.varsOnly === true
  const prConformance = options.prConformance === true
  const forkCommands = options.forkCommands === true
  const hasMonitors = normalizedMonitors !== undefined && normalizedMonitors.length > 0
  const plannedFiles: OnboardPlannedFile[] = varsOnly
    ? []
    : [
        { relativePath: join('.github', 'workflows', 'pulld.yml'), content: buildWorkflowTemplate() },
        ...(forkCommands
          ? [{ relativePath: join('.github', 'workflows', 'pulld-commands.yml'), content: buildCommandsWorkflowTemplate() }]
          : []),
        ...(hasMonitors
          ? [{
              relativePath: join('.github', 'workflows', 'pulld-monitors.yml'),
              content: buildMonitorsWorkflowTemplate(
                normalizedMonitors,
                ...(normalizedPool !== undefined ? [{ pool: normalizedPool }] : []),
              ),
            }]
          : [{ relativePath: join('.github', 'workflows', 'pulld-automations.yml'), content: buildAutomationsWorkflowTemplate() }]),
        { relativePath: '.pulld.yaml', content: buildMinimalPulldConfigTemplate({ preset, prConformance }) },
      ]
  return ok({ variables, secrets, plannedFiles })
}

/** Finds costly files that the rules of this configuration do not mark. */
async function findUnmarkedFiles(dir: string, { policy, protectedPaths = [] }: RepoPulldConfig): Promise<Result<CostlyGroup[], TaskFailure>> {
  const files = await listTrackedFiles(dir)
  return files._tag === 'Err' ? files : ok(findCostlyFiles(files.value, { sensitivePaths: policy.mergeRisk.sensitivePaths, protectedPaths }))
}

async function readHabits({ dryRun, confirm, readHabits: read }: OnboardRepoOptions): Promise<MergeHabits> {
  if (dryRun)
    return { _tag: 'NotRead', reason: 'A preview asks GitHub nothing.' }
  return confirm && read ? read() : { _tag: 'NotRead', reason: 'Setup reads them only when a person can answer.' }
}

/**
 * Shows how the repository merges and which files look costly, and asks about both on one screen.
 * Only a new `.pulld.yaml` takes the answers. A file that is there already belongs to the person.
 */
async function planFindings(plan: OnboardPlan, options: OnboardRepoOptions, dir: string | undefined): Promise<Result<OnboardPlan, TaskFailure>> {
  if (dir === undefined || options.varsOnly)
    return options.markSensitive ? err({ _tag: 'Configuration', message: '--mark-sensitive needs --dir, and does not work with --vars-only.' }) : ok(plan)
  const newConfig = plan.plannedFiles.find(file => file.relativePath === '.pulld.yaml' && (options.force || !existsSync(join(dir, file.relativePath))))
  const config = newConfig ? parseRepoPulldConfigYaml(newConfig.content) : await loadRepoPulldConfig(dir)
  const unmarked = config._tag === 'Err' ? config : await findUnmarkedFiles(dir, config.value)
  if (unmarked._tag === 'Err' && options.markSensitive)
    return unmarked

  let habits = await readHabits(options)
  if (habits._tag === 'Read')
    // With --review-only, no setting changes a review. A setting that is there already is the choice of the person.
    habits = { ...habits, offers: options.reviewOnly ? [] : habits.offers.filter(({ key }) => config._tag === 'Ok' && config.value[key] === undefined) }
  let costly: CostlyFiles = unmarked._tag === 'Err' ? { _tag: 'NotRead', reason: unmarked.error.message } : { _tag: 'Found', groups: unmarked.value, status: 'by_hand' }
  let lines = ''
  let asked = false
  if (newConfig) {
    const offers = habits._tag === 'Read' ? habits.offers : []
    const groups = costly._tag === 'Found' ? costly.groups : []
    const asksCostly = groups.length > 0 && !options.markSensitive
    if (groups.length > 0 && (options.markSensitive || options.dryRun))
      costly = { _tag: 'Found', groups, status: options.markSensitive ? 'marked' : 'offered' }
    if (options.confirm && !options.dryRun && (offers.length > 0 || asksCostly)) {
      const screen = [formatMergeHabits(habits._tag === 'Read' ? { ...habits, offers: [] } : habits), formatCostlyFiles(asksCostly ? { _tag: 'Found', groups, status: 'offered' } : costly)]
      const answers = await options.confirm(screen.join('\n'), [...offers, ...(asksCostly ? [{ question: 'Mark the costly files as sensitive?', careful: 'yes' as const }] : [])])
      if (!answers)
        return err({ _tag: 'Configuration', message: 'You stopped the setup. Nothing changed.' })
      asked = true
      const accepted = offers.filter((_, index) => answers[index])
      lines += accepted.map(({ yaml }) => yaml).join('')
      if (habits._tag === 'Read')
        habits = { ...habits, written: accepted.map(({ key }) => key) }
      if (asksCostly)
        costly = { _tag: 'Found', groups, status: answers[offers.length] ? 'accepted' : 'declined' }
    }
    if (costly._tag === 'Found' && (costly.status === 'marked' || costly.status === 'accepted'))
      lines += formatSensitivePaths(groups)
  }
  return ok({
    ...plan,
    plannedFiles: plan.plannedFiles.map(file => file === newConfig ? { ...file, content: file.content + lines } : file),
    mergeHabits: habits,
    costlyFiles: costly,
    ...(asked ? { asked } : {}),
  })
}

/** Preview or apply one repository plan. No GitHub calls run during preview. */
export async function runOnboardRepo(options: OnboardRepoOptions): Promise<Result<OnboardRepoResult, TaskFailure>> {
  const parsedRepo = parseRepositoryName(options.repo)
  if (parsedRepo._tag === 'Err')
    return err({ _tag: 'Configuration', message: `Invalid repository "${options.repo}": ${parsedRepo.error.message}` })
  const canonicalRepo = `${parsedRepo.value.owner}/${parsedRepo.value.name}`
  const relayRes = validateHttpsUrl(options.relayUrl, '--relay-url', true)
  if (relayRes._tag === 'Err')
    return relayRes
  const cwd = options.cwd ?? process.cwd()
  const targetDir = validatePathArg(options.dir, '--dir', cwd)
  if (targetDir._tag === 'Err')
    return targetDir
  const setup = options.reviewOnly
    ? await planReviews(options, relayRes.value)
    : planWorkflows(options, relayRes.value, cwd)
  if (setup._tag === 'Err')
    return setup
  const plan = await planFindings(setup.value, options, targetDir.value)
  if (plan._tag === 'Err')
    return plan

  if (options.dryRun === true) {
    return ok({
      repo: canonicalRepo,
      ...plan.value,
      action: 'dry_run',
      writtenFiles: [],
      skippedFiles: [],
    })
  }

  const { variables, secrets, plannedFiles } = plan.value
  const readFileFn: OnboardReadFileFn = options.readFile ?? (filePath => readFile(filePath, 'utf8'))
  const secretPayloads = new Map<string, string>()
  for (const secret of secrets) {
    const contentRes = await Promise.resolve().then(() => readFileFn(secret.sourceFile)).then(
      ok,
      () => err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read secret file for ${secret.name}: ${secret.sourceFile}.` }),
    )
    if (contentRes._tag === 'Err')
      return contentRes
    const trimmed = contentRes.value.trim()
    if (trimmed.length === 0)
      return err({ _tag: 'Configuration', message: `Secret file for ${secret.name} is empty: ${secret.sourceFile}.` })
    secretPayloads.set(secret.name, trimmed)
  }

  const execFn: OnboardExecFn = options.exec ?? defaultOnboardExec

  if (plan.value.reviewOnly) {
    if (!targetDir.value)
      return err({ _tag: 'Configuration', message: 'Pass --dir . from the repository root or preview with --dry-run.' })
    for (const file of plannedFiles) {
      const destination = join(targetDir.value, file.relativePath)
      const existing = await readFile(destination, 'utf8').then(ok, (error: NodeJS.ErrnoException) =>
        error.code === 'ENOENT' ? ok(null) : err<TaskFailure>({ _tag: 'Configuration', message: `Cannot read the workflow at ${destination}.` }))
      if (existing._tag === 'Err')
        return existing
      if (!options.force && existing.value !== null && existing.value !== file.content)
        return err({ _tag: 'Configuration', message: `A different workflow exists at ${destination}. Review it before replacing it with --force.` })
    }
    if (new URL(relayRes.value).origin === DEFAULT_PUBLIC_RELAY_URL) {
      const checked = await checkPublicRelayRepo(canonicalRepo, cwd, execFn)
      if (checked._tag === 'Err')
        return checked
    }
  }

  for (const variable of variables) {
    const execRes = await Promise.resolve().then(() => execFn(
      'gh',
      ['variable', 'set', variable.name, '--body', variable.value, '-R', canonicalRepo],
      { cwd },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute gh for variable ${variable.name}: ${error instanceof Error ? error.message : String(error)}`,
    }))
    if (execRes._tag === 'Err')
      return execRes
    if (execRes.value.exitCode !== 0) {
      const detail = (execRes.value.stderr || execRes.value.stdout).trim() || `exit code ${execRes.value.exitCode}`
      return err({ _tag: 'Permanent', message: `Failed to set variable ${variable.name} on ${canonicalRepo}: ${detail}` })
    }
  }

  for (const secret of secrets) {
    const secretValue = secretPayloads.get(secret.name)!
    const execRes = await Promise.resolve().then(() => execFn(
      'gh',
      ['secret', 'set', secret.name, '-R', canonicalRepo],
      { cwd, input: secretValue },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to execute gh for secret ${secret.name}: ${scrubSecretValue(error instanceof Error ? error.message : String(error), secretValue)}`,
    }))
    if (execRes._tag === 'Err')
      return execRes
    if (execRes.value.exitCode !== 0) {
      const rawDetail = (execRes.value.stderr || execRes.value.stdout).trim() || `exit code ${execRes.value.exitCode}`
      const detail = scrubSecretValue(rawDetail, secretValue)
      return err({ _tag: 'Permanent', message: `Failed to set secret ${secret.name} on ${canonicalRepo}: ${detail}` })
    }
  }

  const writtenFiles: string[] = []
  const skippedFiles: string[] = []
  if (targetDir.value !== undefined) {
    const force = options.force === true
    for (const file of plannedFiles) {
      const destination = join(targetDir.value, file.relativePath)
      if (!force && existsSync(destination)) {
        skippedFiles.push(destination)
        continue
      }
      const written = await mkdir(dirname(destination), { recursive: true })
        .then(() => writeFile(destination, file.content, { encoding: 'utf8', flag: force ? 'w' : 'wx' }))
        .then(ok, (error: unknown) => err<TaskFailure>({
          _tag: 'Permanent',
          message: `GitHub settings applied. Cannot write ${destination}. ${error instanceof Error ? error.message : String(error)}`,
        }))
      if (written._tag === 'Err')
        return written
      writtenFiles.push(destination)
    }
  }

  return ok({
    repo: canonicalRepo,
    ...plan.value,
    action: 'applied',
    writtenFiles,
    skippedFiles,
  })
}

export function formatOnboardTextOutput(result: OnboardRepoResult, options: { varsOnly: boolean, dir?: string }): string {
  const lines: string[] = []
  lines.push(result.action === 'dry_run'
    ? `Dry run for ${result.repo} (no changes applied)`
    : result.reviewOnly ? `Prepared pull request reviews for ${result.repo}` : `Onboarded ${result.repo}`)

  lines.push('')
  lines.push('GitHub Actions variables:')
  for (const variable of result.variables) {
    lines.push(result.action === 'dry_run'
      ? `  gh variable set ${variable.name} --body ${variable.value} -R ${result.repo}`
      : `  set ${variable.name}=${variable.value}`)
  }

  if (result.secrets.length > 0) {
    lines.push('')
    lines.push('GitHub Actions secrets (piped via stdin):')
    for (const secret of result.secrets) {
      lines.push(result.action === 'dry_run'
        ? `  gh secret set ${secret.name} -R ${result.repo} < ${secret.sourceFile}`
        : `  set ${secret.name} (from ${secret.sourceFile})`)
    }
  }

  lines.push('')
  if (options.varsOnly) {
    lines.push('Workspace files: skipped (--vars-only)')
  }
  else if (result.action === 'dry_run') {
    lines.push(options.dir
      ? `Workspace files (target: ${options.dir}):`
      : 'Workspace files (pass --dir <path> to write locally):')
    for (const file of result.plannedFiles)
      lines.push(`  - ${file.relativePath}`)
  }
  else if (options.dir) {
    lines.push(`Workspace files (${options.dir}):`)
    for (const path of result.writtenFiles)
      lines.push(`  created ${path}`)
    for (const path of result.skippedFiles)
      lines.push(`  exists (use --force to overwrite): ${path}`)
  }
  else {
    lines.push('Workspace files ready (pass --dir <path> to write locally):')
    for (const file of result.plannedFiles)
      lines.push(`  - ${file.relativePath}`)
  }

  const { asked, mergeHabits, costlyFiles } = result
  // After the questions, only the answers are news.
  if (mergeHabits && !(asked && (mergeHabits._tag === 'NotRead' || mergeHabits.offers.length === 0)))
    lines.push('', formatMergeHabits(mergeHabits).trimEnd())
  if (costlyFiles && !(asked && (costlyFiles._tag === 'NotRead' || costlyFiles.groups.length === 0)))
    lines.push('', formatCostlyFiles(costlyFiles, result.reviewOnly).trimEnd())
  if (costlyFiles?._tag === 'Found' && costlyFiles.status === 'offered')
    lines.push('To mark them, add --mark-sensitive to the command.')
  if (result.action === 'applied' && result.plannedFiles.some(file => file.relativePath === '.pulld.yaml' && /^(?:optionalChecks|mergeRisk):/m.test(file.content)))
    lines.push('', 'These settings count when .pulld.yaml is on your default branch.')

  if (result.reviewOnly) {
    lines.push('', 'Only non-draft pull requests from this repository trigger reviews.')
    if (result.action === 'dry_run')
      lines.push('To apply, run the command with --dir . and remove --dry-run.')
    else
      lines.push('Commit the workflow, start your daemon and open a pull request to confirm the first review.')
  }
  return `${lines.join('\n')}\n`
}
