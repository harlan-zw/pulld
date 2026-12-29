import type { OwnCommands } from './installed-copy.ts'
import type { ServiceExecFn, ServiceFs } from './service.ts'
import type { Result, TaskFailure } from './types.ts'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRepositoryName } from './github-auth.ts'
import { createDefaultServiceFs, defaultServiceExec, upsertDaemonEnvFile } from './service.ts'
import { err, ok } from './types.ts'

const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/
const GITHUB_LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i
const WORKERS_DEV_URL_PATTERN = /https:\/\/([a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]*\.workers\.dev)(?:\/[^\s"'<>]*)?/gi

export type RelayDeployPromptFn = (question: string) => Promise<string>

export interface DeploySelfHostedRelayOptions {
  name?: string
  owners?: string | readonly string[]
  repos?: string | readonly string[]
  dir?: string
  dryRun?: boolean
  cwd?: string
  env?: NodeJS.ProcessEnv
  homeDir?: string
  platform?: NodeJS.Platform
  exec?: ServiceExecFn
  fs?: ServiceFs
  prompt?: RelayDeployPromptFn
  /** Optional secret generator override for deterministic unit testing. */
  generateSecret?: () => string
}

export interface RelayDeployResult {
  action: 'deployed' | 'dry_run'
  workerName: string
  relayDir: string
  relayUrl?: string
  allowedOwners: string[]
  allowedRepos: string[]
  secretsToSet: string[]
  secretsToDelete: string[]
  daemonEnvPath: string
  commands: string[]
}

function scrubRelaySecret(text: string, secret: string): string {
  if (!text || !secret)
    return text
  return text.replaceAll(secret, '[REDACTED]')
}

function splitCsvOrList(input: string | readonly string[] | undefined): string[] {
  if (input === undefined)
    return []
  const rawItems = typeof input === 'string' ? input.split(',') : input
  const items: string[] = []
  for (const part of rawItems) {
    const trimmed = part.trim()
    if (trimmed.length > 0 && !items.includes(trimmed))
      items.push(trimmed)
  }
  return items
}

export function validateWorkerName(raw: string | undefined): Result<string, TaskFailure> {
  const name = (raw ?? 'pulld-relay').trim()
  if (!WORKER_NAME_PATTERN.test(name)) {
    return err({
      _tag: 'Configuration',
      message: `Invalid Worker name "${name}". Use 1 to 63 lowercase letters, digits, or hyphens starting with a letter or digit.`,
    })
  }
  return ok(name)
}

export function validateAllowedOwners(raw: string | readonly string[] | undefined): Result<string[], TaskFailure> {
  const owners = splitCsvOrList(raw)
  for (const owner of owners) {
    if (!GITHUB_LOGIN_PATTERN.test(owner)) {
      return err({
        _tag: 'Configuration',
        message: `Invalid GitHub owner login "${owner}" in --owners.`,
      })
    }
  }
  return ok(owners)
}

export function validateAllowedRepos(raw: string | readonly string[] | undefined): Result<string[], TaskFailure> {
  const repos = splitCsvOrList(raw)
  const canonical: string[] = []
  for (const repo of repos) {
    const parsed = parseRepositoryName(repo)
    if (parsed._tag === 'Err') {
      return err({
        _tag: 'Configuration',
        message: `Invalid repository "${repo}" in --repos: ${parsed.error.message}`,
      })
    }
    const slug = `${parsed.value.owner}/${parsed.value.name}`
    if (!canonical.includes(slug))
      canonical.push(slug)
  }
  return ok(canonical)
}

async function readWranglerConfigFile(dirPath: string, fs: ServiceFs): Promise<{ filePath: string, content: string } | null> {
  for (const filename of ['wrangler.jsonc', 'wrangler.toml']) {
    const filePath = join(dirPath, filename)
    if (!fs.exists(filePath))
      continue
    const content = await fs.readFile(filePath).catch(() => null)
    if (content !== null)
      return { filePath, content }
  }
  return null
}

function isPulldRelayWranglerConfig(content: string): boolean {
  return /\bBridgeRelay\b/.test(content)
}

async function resolveRelayDir(explicitDir: string | undefined, cwd: string, fs: ServiceFs): Promise<Result<string, TaskFailure>> {
  if (explicitDir !== undefined) {
    const trimmed = explicitDir.trim()
    if (!trimmed || trimmed.includes('\0'))
      return err({ _tag: 'Configuration', message: '--dir must be a valid relay directory path.' })
    const candidate = resolve(cwd, trimmed)
    const config = await readWranglerConfigFile(candidate, fs)
    if (!config) {
      return err({
        _tag: 'Configuration',
        message: `No wrangler.jsonc or wrangler.toml found in ${candidate}. Pass --dir pointing to the Pulld relay directory.`,
      })
    }
    if (!isPulldRelayWranglerConfig(config.content)) {
      return err({
        _tag: 'Configuration',
        message: `${config.filePath} does not define the Pulld BridgeRelay worker. Pass --dir pointing to the Pulld relay directory.`,
      })
    }
    return ok(candidate)
  }

  const currentFile = fileURLToPath(import.meta.url)
  const candidates = [
    resolve(dirname(currentFile), '../relay'),
    resolve(dirname(currentFile), '../../relay'),
    resolve(cwd, 'relay'),
    cwd,
  ]
  for (const candidate of candidates) {
    const config = await readWranglerConfigFile(candidate, fs)
    if (config && isPulldRelayWranglerConfig(config.content))
      return ok(candidate)
  }
  return err({
    _tag: 'Configuration',
    message: 'Could not locate a Pulld BridgeRelay wrangler.jsonc. Pass --dir <path-to-relay>.',
  })
}

function resolveWranglerBinary(relayDir: string, fs: ServiceFs, platform: NodeJS.Platform): string {
  const binName = platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  const localBin = join(relayDir, 'node_modules', '.bin', binName)
  return fs.exists(localBin) ? localBin : 'wrangler'
}

export function parseDeployedWorkersDevUrl(output: string, workerName: string): string | null {
  const matches: string[] = []
  for (const match of output.matchAll(WORKERS_DEV_URL_PATTERN)) {
    const host = match[1]?.toLowerCase()
    if (host)
      matches.push(`https://${host}`)
  }
  if (matches.length === 0)
    return null
  const exactPrefix = `https://${workerName.toLowerCase()}.`
  const exact = matches.find(url => url.startsWith(exactPrefix))
  return exact ?? matches[0] ?? null
}

function resolveDaemonEnvPath(env: NodeJS.ProcessEnv, homeOverride?: string): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  if (xdg)
    return join(xdg, 'pulld', 'daemon.env')
  const home = homeOverride?.trim() || env.HOME?.trim() || homedir()
  return join(home, '.config', 'pulld', 'daemon.env')
}

/**
 * Deploys the Pulld relay Worker ONLY to the user's own Cloudflare account via local `wrangler`.
 * Deploys the Worker first (so first-time Cloudflare Worker creation succeeds), generates a
 * 32-byte random `PULLD_DAEMON_TOKEN`, pipes all secrets strictly via stdin to `wrangler secret put`,
 * and writes `PULLD_DAEMON_TOKEN` and `PULLD_RELAY_URL` to `0o600` `~/.config/pulld/daemon.env`
 * without ever echoing secrets to stdout or logs.
 */
export async function deploySelfHostedRelay(
  options: DeploySelfHostedRelayOptions = {},
): Promise<Result<RelayDeployResult, TaskFailure>> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const platform = options.platform ?? process.platform
  const fs = options.fs ?? createDefaultServiceFs()
  const exec = options.exec ?? defaultServiceExec

  const nameRes = validateWorkerName(options.name)
  if (nameRes._tag === 'Err')
    return nameRes
  const workerName = nameRes.value

  let ownersInput = options.owners
  if (ownersInput === undefined && options.repos === undefined && options.prompt) {
    const answer = await options.prompt('Allowed GitHub owners (comma-separated logins): ')
    ownersInput = answer
  }

  const ownersRes = validateAllowedOwners(ownersInput)
  if (ownersRes._tag === 'Err')
    return ownersRes
  const allowedOwners = ownersRes.value

  const reposRes = validateAllowedRepos(options.repos)
  if (reposRes._tag === 'Err')
    return reposRes
  const allowedRepos = reposRes.value

  if (allowedOwners.length === 0 && allowedRepos.length === 0) {
    return err({
      _tag: 'Configuration',
      message: 'Specify --owners <login,...> or --repos <owner/repo,...> so your relay only accepts your own GitHub Actions OIDC tokens.',
    })
  }

  const relayDirRes = await resolveRelayDir(options.dir, cwd, fs)
  if (relayDirRes._tag === 'Err')
    return relayDirRes
  const relayDir = relayDirRes.value

  const daemonEnvPath = resolveDaemonEnvPath(env, options.homeDir)
  // relay/src/index.ts `daemonSecret()` prefers PULLD_DAEMON_TOKEN over legacy PULLD_BRIDGE_SECRET.
  const secretsToSet: string[] = ['PULLD_DAEMON_TOKEN']
  const secretsToDelete: string[] = []
  if (allowedOwners.length > 0)
    secretsToSet.push('PULLD_OIDC_ALLOWED_OWNERS')
  else
    secretsToDelete.push('PULLD_OIDC_ALLOWED_OWNERS')
  if (allowedRepos.length > 0)
    secretsToSet.push('PULLD_OIDC_ALLOWED_REPOS')
  else
    secretsToDelete.push('PULLD_OIDC_ALLOWED_REPOS')

  const plannedCommands = [
    `wrangler deploy --name ${workerName}`,
    ...secretsToSet.map(secretName => `wrangler secret put ${secretName} --name ${workerName}`),
    ...secretsToDelete.map(secretName => `wrangler secret delete ${secretName} --name ${workerName} --force`),
  ]

  if (options.dryRun === true) {
    return ok({
      action: 'dry_run',
      workerName,
      relayDir,
      allowedOwners,
      allowedRepos,
      secretsToSet,
      secretsToDelete,
      daemonEnvPath,
      commands: plannedCommands,
    })
  }

  const wranglerBin = resolveWranglerBinary(relayDir, fs, platform)

  const versionRes = await Promise.resolve().then(() => exec(wranglerBin, ['--version'], { cwd: relayDir })).then(
    ok,
    (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Wrangler CLI is not available (${error instanceof Error ? error.message : String(error)}). Install wrangler and sign in to your own Cloudflare account.`,
    }),
  )
  if (versionRes._tag === 'Err')
    return versionRes
  if (versionRes.value.exitCode !== 0) {
    const detail = (versionRes.value.stderr || versionRes.value.stdout).trim() || `exit code ${versionRes.value.exitCode}`
    return err({
      _tag: 'Configuration',
      message: `Wrangler CLI check failed: ${detail}. Install wrangler before deploying your relay.`,
    })
  }

  const whoamiRes = await Promise.resolve().then(() => exec(wranglerBin, ['whoami'], { cwd: relayDir })).then(
    ok,
    (error: unknown) => err<TaskFailure>({
      _tag: 'Configuration',
      message: `Failed to verify Cloudflare account via wrangler whoami: ${error instanceof Error ? error.message : String(error)}`,
    }),
  )
  if (whoamiRes._tag === 'Err')
    return whoamiRes
  if (whoamiRes.value.exitCode !== 0 || /not authenticated|not logged in/i.test(`${whoamiRes.value.stdout}\n${whoamiRes.value.stderr}`)) {
    return err({
      _tag: 'Authorization',
      message: 'Wrangler is not signed in to a Cloudflare account. Run "wrangler login" to deploy to your own account.',
    })
  }

  // Deploy the Worker BEFORE putting secrets so first-time Cloudflare Worker creation succeeds.
  const deployRes = await Promise.resolve().then(() => exec(
    wranglerBin,
    ['deploy', '--name', workerName],
    { cwd: relayDir },
  )).then(ok, (error: unknown) => err<TaskFailure>({
    _tag: 'Transient',
    message: `Failed to run wrangler deploy: ${error instanceof Error ? error.message : String(error)}`,
  }))
  if (deployRes._tag === 'Err')
    return deployRes
  if (deployRes.value.exitCode !== 0) {
    const rawDetail = (deployRes.value.stderr || deployRes.value.stdout).trim() || `exit code ${deployRes.value.exitCode}`
    return err({
      _tag: 'Permanent',
      message: `wrangler deploy failed: ${rawDetail}`,
    })
  }

  const combinedOutput = `${deployRes.value.stdout}\n${deployRes.value.stderr}`
  const relayUrl = parseDeployedWorkersDevUrl(combinedOutput, workerName)
  if (!relayUrl) {
    return err({
      _tag: 'Permanent',
      message: `wrangler deploy succeeded but did not emit a https://${workerName}.<subaccount>.workers.dev URL.`,
    })
  }

  const generateSecret = options.generateSecret ?? (() => randomBytes(32).toString('hex'))
  const daemonToken = generateSecret().trim()
  if (!/^[a-f0-9]{32,128}$/i.test(daemonToken)) {
    return err({
      _tag: 'Configuration',
      message: 'Generated PULLD_DAEMON_TOKEN failed entropy format validation.',
    })
  }

  const secretPayloads: Array<{ name: string, value: string }> = [
    { name: 'PULLD_DAEMON_TOKEN', value: daemonToken },
  ]
  if (allowedOwners.length > 0)
    secretPayloads.push({ name: 'PULLD_OIDC_ALLOWED_OWNERS', value: allowedOwners.join(',') })
  if (allowedRepos.length > 0)
    secretPayloads.push({ name: 'PULLD_OIDC_ALLOWED_REPOS', value: allowedRepos.join(',') })

  for (const item of secretPayloads) {
    const putRes = await Promise.resolve().then(() => exec(
      wranglerBin,
      ['secret', 'put', item.name, '--name', workerName],
      { cwd: relayDir, input: item.value },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to run wrangler secret put ${item.name}: ${scrubRelaySecret(error instanceof Error ? error.message : String(error), daemonToken)}`,
    }))
    if (putRes._tag === 'Err')
      return putRes
    if (putRes.value.exitCode !== 0) {
      const rawDetail = (putRes.value.stderr || putRes.value.stdout).trim() || `exit code ${putRes.value.exitCode}`
      return err({
        _tag: 'Permanent',
        message: `wrangler secret put ${item.name} failed: ${scrubRelaySecret(rawDetail, daemonToken)}`,
      })
    }
  }

  for (const staleSecret of secretsToDelete) {
    const deleteRes = await Promise.resolve().then(() => exec(
      wranglerBin,
      ['secret', 'delete', staleSecret, '--name', workerName, '--force'],
      { cwd: relayDir },
    )).then(ok, (error: unknown) => err<TaskFailure>({
      _tag: 'Transient',
      message: `Failed to run wrangler secret delete ${staleSecret}: ${scrubRelaySecret(error instanceof Error ? error.message : String(error), daemonToken)}`,
    }))
    if (deleteRes._tag === 'Err')
      return deleteRes
    if (deleteRes.value.exitCode !== 0) {
      const rawDetail = (deleteRes.value.stderr || deleteRes.value.stdout).trim() || `exit code ${deleteRes.value.exitCode}`
      if (!/not found|does not exist|no such secret|10007|could not find/i.test(rawDetail)) {
        return err({
          _tag: 'Permanent',
          message: `wrangler secret delete ${staleSecret} failed: ${scrubRelaySecret(rawDetail, daemonToken)}`,
        })
      }
    }
  }

  const envWriteRes = await upsertDaemonEnvFile({
    envFilePath: daemonEnvPath,
    entries: {
      PULLD_RELAY_URL: relayUrl,
      PULLD_DAEMON_TOKEN: daemonToken,
    },
    fs,
    overwriteKeys: true,
  })
  if (envWriteRes._tag === 'Err')
    return envWriteRes

  return ok({
    action: 'deployed',
    workerName,
    relayDir,
    relayUrl,
    allowedOwners,
    allowedRepos,
    secretsToSet,
    secretsToDelete,
    daemonEnvPath,
    commands: plannedCommands,
  })
}

export function formatRelayDeployTextOutput(result: RelayDeployResult, commands: OwnCommands): string {
  const lines: string[] = [
    result.action === 'dry_run'
      ? `Dry run for self-hosted relay "${result.workerName}" (no secrets generated, no changes applied)`
      : `Deployed self-hosted relay "${result.workerName}" to your Cloudflare account`,
    `Relay directory: ${result.relayDir}`,
  ]
  if (result.relayUrl)
    lines.push(`Relay URL: ${result.relayUrl}`)
  if (result.allowedOwners.length > 0)
    lines.push(`Allowed OIDC owners: ${result.allowedOwners.join(', ')}`)
  if (result.allowedRepos.length > 0)
    lines.push(`Allowed OIDC repos: ${result.allowedRepos.join(', ')}`)

  lines.push('')
  lines.push(result.action === 'dry_run' ? 'Secrets to set via stdin:' : 'Secrets configured via stdin:')
  for (const name of result.secretsToSet)
    lines.push(`  - ${name}`)

  lines.push('')
  lines.push(result.action === 'dry_run'
    ? `Daemon credentials file (will be written chmod 600): ${result.daemonEnvPath}`
    : `Saved PULLD_RELAY_URL and PULLD_DAEMON_TOKEN (chmod 600): ${result.daemonEnvPath}`)

  if (result.action === 'deployed' && result.relayUrl) {
    lines.push('')
    lines.push('Next steps:')
    lines.push(`  ${commands.pulldemon} init --relay ${result.relayUrl}`)
    lines.push(...commands.installService(` --relay ${result.relayUrl} --dry-run`).map(line => `  ${line}`))
  }
  return `${lines.join('\n')}\n`
}
