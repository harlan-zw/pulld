import type { ServiceExecFn, ServiceExecOptions, ServiceFs } from '../src/service.ts'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { describeOwnCommands } from '../src/installed-copy.ts'
import {
  deploySelfHostedRelay,
  formatRelayDeployTextOutput,
  parseDeployedWorkersDevUrl,
} from '../src/relay-deploy.ts'

interface RecordedCall {
  command: string
  args: readonly string[]
  options: ServiceExecOptions | undefined
}

function createMemoryFs(initial: Record<string, string> = {}): {
  fs: ServiceFs
  files: Map<string, { content: string, mode: number }>
} {
  const files = new Map<string, { content: string, mode: number }>()
  for (const [k, v] of Object.entries(initial))
    files.set(k, { content: v, mode: 0o644 })

  const fs: ServiceFs = {
    exists: p => files.has(p),
    mkdir: async () => {},
    readFile: async (p) => {
      const entry = files.get(p)
      if (!entry)
        throw new Error(`ENOENT: ${p}`)
      return entry.content
    },
    writeFile: async (p, content, options) => {
      files.set(p, { content, mode: options?.mode ?? 0o644 })
    },
    chmod: async (p, mode) => {
      const entry = files.get(p)
      if (entry)
        entry.mode = mode
    },
    rm: async (p) => {
      files.delete(p)
    },
  }
  return { fs, files }
}

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true })
})

const BRIDGE_RELAY_WRANGLER_JSONC = JSON.stringify({
  name: 'pulld-relay',
  durable_objects: { bindings: [{ name: 'BRIDGE_RELAY', class_name: 'BridgeRelay' }] },
})

describe('self-hosted pulld relay deploy', () => {
  it('validates worker names, owners, repos, BridgeRelay wrangler config, and refuses missing OIDC allowlist', async () => {
    const { fs } = createMemoryFs({
      '/repo/relay/wrangler.jsonc': BRIDGE_RELAY_WRANGLER_JSONC,
      '/repo/unrelated/wrangler.jsonc': '{ "name": "some-other-worker" }',
    })

    // Unrelated Cloudflare Worker directory without BridgeRelay must be rejected
    const unrelatedRes = await deploySelfHostedRelay({
      name: 'pulld-relay',
      owners: 'alice',
      dir: '/repo/unrelated',
      dryRun: true,
      fs,
    })
    expect(unrelatedRes._tag).toBe('Err')
    if (unrelatedRes._tag === 'Err')
      expect(unrelatedRes.error.message).toContain('BridgeRelay')

    expect((await deploySelfHostedRelay({
      name: 'Invalid_Worker_Name',
      owners: 'alice',
      dir: '/repo/relay',
      dryRun: true,
      fs,
    }))._tag).toBe('Err')

    expect((await deploySelfHostedRelay({
      name: '-bad-start',
      owners: 'alice',
      dir: '/repo/relay',
      dryRun: true,
      fs,
    }))._tag).toBe('Err')

    expect((await deploySelfHostedRelay({
      name: 'pulld-relay',
      owners: 'bad owner!',
      dir: '/repo/relay',
      dryRun: true,
      fs,
    }))._tag).toBe('Err')

    expect((await deploySelfHostedRelay({
      name: 'pulld-relay',
      owners: 'alice',
      repos: 'not-a-repo',
      dir: '/repo/relay',
      dryRun: true,
      fs,
    }))._tag).toBe('Err')

    expect((await deploySelfHostedRelay({
      name: 'pulld-relay',
      dir: '/repo/relay',
      dryRun: true,
      fs,
    }))._tag).toBe('Err')
  })

  it('plans deployment in --dry-run without generating secrets or calling wrangler', async () => {
    const { fs, files } = createMemoryFs({ '/repo/relay/wrangler.jsonc': BRIDGE_RELAY_WRANGLER_JSONC })
    let execCalled = false
    let secretGenerated = false

    const res = await deploySelfHostedRelay({
      name: 'my-pulld-relay',
      owners: 'alice,acme-org',
      repos: 'alice/app',
      dir: '/repo/relay',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      dryRun: true,
      fs,
      exec: async () => {
        execCalled = true
        return { exitCode: 0, stdout: '', stderr: '' }
      },
      generateSecret: () => {
        secretGenerated = true
        return 'a'.repeat(64)
      },
    })

    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return
    expect(execCalled).toBe(false)
    expect(secretGenerated).toBe(false)
    expect(res.value.action).toBe('dry_run')
    expect(res.value.workerName).toBe('my-pulld-relay')
    expect(res.value.allowedOwners).toEqual(['alice', 'acme-org'])
    expect(res.value.allowedRepos).toEqual(['alice/app'])
    expect(res.value.secretsToSet).toEqual([
      'PULLD_DAEMON_TOKEN',
      'PULLD_OIDC_ALLOWED_OWNERS',
      'PULLD_OIDC_ALLOWED_REPOS',
    ])
    expect(res.value.commands).toEqual([
      'wrangler deploy --name my-pulld-relay',
      'wrangler secret put PULLD_DAEMON_TOKEN --name my-pulld-relay',
      'wrangler secret put PULLD_OIDC_ALLOWED_OWNERS --name my-pulld-relay',
      'wrangler secret put PULLD_OIDC_ALLOWED_REPOS --name my-pulld-relay',
    ])
    expect(res.value.daemonEnvPath).toBe('/home/alice/.config/pulld/daemon.env')
    expect(files.has('/home/alice/.config/pulld/daemon.env')).toBe(false)

    const text = formatRelayDeployTextOutput(res.value, describeOwnCommands('/usr/lib/node_modules/pulldemon/bin/pulld.mjs', {}))
    expect(text).toContain('my-pulld-relay')
    expect(text).toContain('no secrets generated')
    expect(text).not.toContain('a'.repeat(32))
  })

  it('pipes generated secret strictly via stdin, deploys via user wrangler, saves 0o600 daemon.env, and never leaks secrets', async () => {
    const home = await mkdtemp(join(tmpdir(), 'pulld-relay-home-'))
    const relayDir = await mkdtemp(join(tmpdir(), 'pulld-relay-src-'))
    tempDirs.push(home, relayDir)
    await writeFile(join(relayDir, 'wrangler.jsonc'), `${BRIDGE_RELAY_WRANGLER_JSONC}\n`, 'utf8')

    const fixedSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
    const calls: RecordedCall[] = []
    const mockExec: ServiceExecFn = async (command, args, options) => {
      calls.push({ command, args: [...args], options })
      if (args[0] === '--version')
        return { exitCode: 0, stdout: 'wrangler 4.0.0\n', stderr: '' }
      if (args[0] === 'whoami')
        return { exitCode: 0, stdout: 'You are logged in with an OAuth Token, associated with the email alice@example.com.\n', stderr: '' }
      if (args[0] === 'secret' && args[1] === 'put')
        return { exitCode: 0, stdout: 'Success!\n', stderr: '' }
      if (args[0] === 'deploy') {
        return {
          exitCode: 0,
          stdout: 'Deployed my-relay triggers (0.88 sec)\n  https://my-relay.alice-acct.workers.dev\n',
          stderr: '',
        }
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected command' }
    }

    const res = await deploySelfHostedRelay({
      name: 'my-relay',
      owners: 'alice',
      repos: 'alice/site',
      dir: relayDir,
      homeDir: home,
      env: { HOME: home },
      exec: mockExec,
      generateSecret: () => fixedSecret,
    })

    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return

    expect(res.value.action).toBe('deployed')
    expect(res.value.relayUrl).toBe('https://my-relay.alice-acct.workers.dev')

    // Never expose secret in result JSON or formatted stdout text
    expect(JSON.stringify(res.value)).not.toContain(fixedSecret)
    expect(formatRelayDeployTextOutput(res.value, describeOwnCommands('/usr/lib/node_modules/pulldemon/bin/pulld.mjs', {}))).not.toContain(fixedSecret)

    // Never pass secret on CLI argv; MUST deploy Worker BEFORE putting secrets via stdin
    for (const call of calls)
      expect(call.args.join(' ')).not.toContain(fixedSecret)

    const deployIdx = calls.findIndex(c => c.args[0] === 'deploy')
    const tokenPutIdx = calls.findIndex(c => c.args[0] === 'secret' && c.args[2] === 'PULLD_DAEMON_TOKEN')
    expect(deployIdx).toBeGreaterThan(-1)
    expect(tokenPutIdx).toBeGreaterThan(deployIdx)

    const daemonTokenCall = calls[tokenPutIdx]
    expect(daemonTokenCall?.options?.input).toBe(fixedSecret)

    const ownersCall = calls.find(c => c.args[0] === 'secret' && c.args[2] === 'PULLD_OIDC_ALLOWED_OWNERS')
    expect(ownersCall?.options?.input).toBe('alice')

    const reposCall = calls.find(c => c.args[0] === 'secret' && c.args[2] === 'PULLD_OIDC_ALLOWED_REPOS')
    expect(reposCall?.options?.input).toBe('alice/site')

    // Verify daemon.env written with strict 0o600 permissions
    const envPath = join(home, '.config', 'pulld', 'daemon.env')
    const envStat = await stat(envPath)
    expect(envStat.mode & 0o777).toBe(0o600)
    const envContent = await readFile(envPath, 'utf8')
    expect(envContent).toContain('PULLD_RELAY_URL=https://my-relay.alice-acct.workers.dev')
    expect(envContent).toContain(`PULLD_DAEMON_TOKEN=${fixedSecret}`)
  })

  it('deletes omitted OIDC allowlist secrets on re-deploy while ignoring not-found errors', async () => {
    const { fs } = createMemoryFs({ '/repo/relay/wrangler.jsonc': BRIDGE_RELAY_WRANGLER_JSONC })
    const calls: RecordedCall[] = []
    const res = await deploySelfHostedRelay({
      name: 'my-relay',
      owners: 'alice',
      dir: '/repo/relay',
      homeDir: '/home/alice',
      env: { HOME: '/home/alice' },
      fs,
      generateSecret: () => 'b'.repeat(64),
      exec: async (command, args, options) => {
        calls.push({ command, args: [...args], options })
        if (args[0] === '--version' || args[0] === 'whoami')
          return { exitCode: 0, stdout: 'ok', stderr: '' }
        if (args[0] === 'deploy')
          return { exitCode: 0, stdout: 'https://my-relay.alice.workers.dev\n', stderr: '' }
        if (args[0] === 'secret' && args[1] === 'put')
          return { exitCode: 0, stdout: 'ok', stderr: '' }
        if (args[0] === 'secret' && args[1] === 'delete')
          return { exitCode: 1, stdout: '', stderr: 'Secret not found (10007)' }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' }
      },
    })
    expect(res._tag).toBe('Ok')
    if (res._tag !== 'Ok')
      return
    expect(res.value.secretsToDelete).toEqual(['PULLD_OIDC_ALLOWED_REPOS'])
    expect(calls.some(c =>
      c.args[0] === 'secret'
      && c.args[1] === 'delete'
      && c.args[2] === 'PULLD_OIDC_ALLOWED_REPOS'
      && c.args.includes('--force'),
    )).toBe(true)
  })

  it('fails closed when wrangler is not signed in and scrubs secrets if wrangler fails', async () => {
    const { fs } = createMemoryFs({ '/repo/relay/wrangler.jsonc': BRIDGE_RELAY_WRANGLER_JSONC })

    const unauth = await deploySelfHostedRelay({
      name: 'pulld-relay',
      owners: 'alice',
      dir: '/repo/relay',
      fs,
      exec: async (_cmd, args) => {
        if (args[0] === '--version')
          return { exitCode: 0, stdout: '4.0.0', stderr: '' }
        return { exitCode: 1, stdout: '', stderr: 'You are not authenticated. Please run wrangler login.' }
      },
    })
    expect(unauth._tag).toBe('Err')
    if (unauth._tag === 'Err')
      expect(unauth.error._tag).toBe('Authorization')

    const leakedSecret = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210'
    const secretPutFail = await deploySelfHostedRelay({
      name: 'pulld-relay',
      owners: 'alice',
      dir: '/repo/relay',
      fs,
      generateSecret: () => leakedSecret,
      exec: async (_cmd, args) => {
        if (args[0] === '--version' || args[0] === 'whoami')
          return { exitCode: 0, stdout: 'ok', stderr: '' }
        if (args[0] === 'deploy')
          return { exitCode: 0, stdout: 'https://pulld-relay.acct.workers.dev\n', stderr: '' }
        return { exitCode: 1, stdout: '', stderr: `failed pushing ${leakedSecret}` }
      },
    })
    expect(secretPutFail._tag).toBe('Err')
    if (secretPutFail._tag === 'Err') {
      expect(secretPutFail.error.message).not.toContain(leakedSecret)
      expect(secretPutFail.error.message).toContain('[REDACTED]')
    }

    expect(parseDeployedWorkersDevUrl('  https://other.acct.workers.dev\n  https://pulld-relay.acct.workers.dev/', 'pulld-relay'))
      .toBe('https://pulld-relay.acct.workers.dev')
  })
})
