import type { ActionWebSocket } from '../src/action.ts'
import type { AgentDriver } from '../src/drivers/types.ts'
import type { DaemonToRelayFrame, JobSpec, RelayToDaemonFrame } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import {
  decodeSealedSnapshot,
  derivePublicKeyFromPrivateKey,
  E2EE_ENVELOPE_ALG,
  E2EE_ENVELOPE_VERSION,
  E2EE_PRIVATE_KEY_PREFIX,
  E2EE_PUBLIC_KEY_PREFIX,
  encodeSealedSnapshot,
  formatSnapshotAad,
  generateE2eeKeyPair,
  isSealedEnvelope,
  isSealedSnapshotBuffer,
  loadE2eeKeyPair,
  loadOrCreateE2eeKeyPair,
  openBytes,
  openJson,
  parseE2eePrivateKey,
  parseE2eePublicKey,
  sealBytes,
  sealJson,
  SNAPSHOT_E2EE_MAGIC,
} from '../src/crypto.ts'
import { startPulldDaemon } from '../src/daemon.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { ok } from '../src/types.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-crypto-test-'))
  tempDirs.push(dir)
  return dir
}

function flipBase64UrlByte(segment: string): string {
  const bytes = Buffer.from(segment, 'base64url')
  bytes[0] = (bytes[0] ?? 0) ^ 0xFF
  return bytes.toString('base64url')
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('zero-knowledge E2EE sealed box (src/crypto.ts)', () => {
  it('generates prefixed X25519 key pairs and derives matching public key', () => {
    const pair = generateE2eeKeyPair()
    expect(pair.publicKey.startsWith(E2EE_PUBLIC_KEY_PREFIX)).toBe(true)
    expect(pair.privateKey.startsWith(E2EE_PRIVATE_KEY_PREFIX)).toBe(true)

    const pubBytes = parseE2eePublicKey(pair.publicKey)
    const privBytes = parseE2eePrivateKey(pair.privateKey)
    expect(pubBytes._tag).toBe('Ok')
    expect(privBytes._tag).toBe('Ok')
    if (pubBytes._tag === 'Ok')
      expect(pubBytes.value.byteLength).toBe(32)
    if (privBytes._tag === 'Ok')
      expect(privBytes.value.byteLength).toBe(32)

    const derived = derivePublicKeyFromPrivateKey(pair.privateKey)
    expect(derived).toEqual({ _tag: 'Ok', value: pair.publicKey })
  })

  it('rejects invalid key prefixes, non-canonical base64url, wrong length, and all-zero keys', () => {
    expect(parseE2eePublicKey('wrong_prefix.aaaa')._tag).toBe('Err')
    expect(parseE2eePrivateKey('pulld_pk_v1.aaaa')._tag).toBe('Err')
    expect(parseE2eePublicKey(`${E2EE_PUBLIC_KEY_PREFIX}short`)._tag).toBe('Err')
    expect(parseE2eePrivateKey(`${E2EE_PRIVATE_KEY_PREFIX}not+base64/url=`)._tag).toBe('Err')

    const allZero = Buffer.alloc(32).toString('base64url')
    expect(parseE2eePublicKey(`${E2EE_PUBLIC_KEY_PREFIX}${allZero}`)._tag).toBe('Err')
    expect(parseE2eePrivateKey(`${E2EE_PRIVATE_KEY_PREFIX}${allZero}`)._tag).toBe('Err')
  })

  it('round-trips arbitrary bytes and empty payloads with ephemeral keys', () => {
    const pair = generateE2eeKeyPair()
    const aad = 'pulld:v1:job_123:owner/repo:snapshot'
    const payload = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255])

    const sealed1 = sealBytes(payload, pair.publicKey, aad)
    const sealed2 = sealBytes(payload, pair.publicKey, aad)
    expect(sealed1._tag).toBe('Ok')
    expect(sealed2._tag).toBe('Ok')
    if (sealed1._tag !== 'Ok' || sealed2._tag !== 'Ok')
      return

    expect(isSealedEnvelope(sealed1.value)).toBe(true)
    expect(sealed1.value._tag).toBe('SealedEnvelope')
    expect(sealed1.value.v).toBe(E2EE_ENVELOPE_VERSION)
    expect(sealed1.value.alg).toBe(E2EE_ENVELOPE_ALG)
    expect(sealed1.value.aad).toBe(aad)
    // Ephemeral public key and nonce must be unique per encryption.
    expect(sealed1.value.epk).not.toBe(sealed2.value.epk)
    expect(sealed1.value.iv).not.toBe(sealed2.value.iv)
    expect(sealed1.value.ct).not.toBe(sealed2.value.ct)

    const opened = openBytes(sealed1.value, pair.privateKey, aad)
    expect(opened._tag).toBe('Ok')
    if (opened._tag === 'Ok')
      expect(Buffer.from(opened.value)).toEqual(Buffer.from(payload))

    // Empty byte payload must also round-trip cleanly.
    const sealedEmpty = sealBytes(new Uint8Array(0), pair.publicKey, aad)
    expect(sealedEmpty._tag).toBe('Ok')
    if (sealedEmpty._tag === 'Ok') {
      const openedEmpty = openBytes(sealedEmpty.value, pair.privateKey, aad)
      expect(openedEmpty._tag).toBe('Ok')
      if (openedEmpty._tag === 'Ok')
        expect(openedEmpty.value.byteLength).toBe(0)
    }
  })

  it('round-trips structured JSON values', () => {
    const pair = generateE2eeKeyPair()
    const aad = 'pulld:v1:job_42:harlan-zw/pulld:prompt'
    const value = { repo: 'harlan-zw/pulld', nested: [1, true, null, { ok: 'yes' }] }

    const sealed = sealJson(value, pair.publicKey, aad)
    expect(sealed._tag).toBe('Ok')
    if (sealed._tag !== 'Ok')
      return

    const opened = openJson(sealed.value, pair.privateKey, aad)
    expect(opened).toEqual({ _tag: 'Ok', value })
  })

  it('rejects tampered ciphertext, tag, iv, epk, wrong recipient key, and mismatched AAD (cross-job/cross-repo swap)', () => {
    const recipient = generateE2eeKeyPair()
    const otherRecipient = generateE2eeKeyPair()
    const aad = formatSnapshotAad('job_aaa', 'Owner/RepoA')
    const sealedRes = sealBytes(Buffer.from('sensitive repository tarball bytes', 'utf8'), recipient.publicKey, aad)
    expect(sealedRes._tag).toBe('Ok')
    if (sealedRes._tag !== 'Ok')
      return
    const env = sealedRes.value

    // Tampered ciphertext
    expect(openBytes({ ...env, ct: flipBase64UrlByte(env.ct) }, recipient.privateKey, aad)._tag).toBe('Err')
    // Tampered auth tag
    expect(openBytes({ ...env, tag: flipBase64UrlByte(env.tag) }, recipient.privateKey, aad)._tag).toBe('Err')
    // Tampered IV
    expect(openBytes({ ...env, iv: flipBase64UrlByte(env.iv) }, recipient.privateKey, aad)._tag).toBe('Err')
    // Tampered ephemeral public key
    expect(openBytes({ ...env, epk: flipBase64UrlByte(env.epk) }, recipient.privateKey, aad)._tag).toBe('Err')
    // Wrong private key
    expect(openBytes(env, otherRecipient.privateKey, aad)._tag).toBe('Err')

    // Cross-job AAD mismatch
    const otherJobAad = formatSnapshotAad('job_bbb', 'Owner/RepoA')
    const crossJob = openBytes(env, recipient.privateKey, otherJobAad)
    expect(crossJob._tag).toBe('Err')
    if (crossJob._tag === 'Err')
      expect(crossJob.error._tag).toBe('Authorization')

    // Cross-repo AAD mismatch (even if attacker rewrites envelope.aad to match expectedAad!)
    const otherRepoAad = formatSnapshotAad('job_aaa', 'Owner/RepoB')
    expect(openBytes(env, recipient.privateKey, otherRepoAad)._tag).toBe('Err')
    expect(openBytes({ ...env, aad: otherRepoAad }, recipient.privateKey, otherRepoAad)._tag).toBe('Err')

    // Wrong version or alg
    expect(openBytes({ ...env, v: 2 }, recipient.privateKey, aad)._tag).toBe('Err')
    expect(openBytes({ ...env, alg: 'aes-128-gcm' }, recipient.privateKey, aad)._tag).toBe('Err')
  })

  it('encodes and decodes PULLD_E2EE_V1 snapshot wire format', () => {
    const pair = generateE2eeKeyPair()
    const aad = formatSnapshotAad('job_snap_1', 'Harlan-ZW/Pulld')
    expect(aad).toBe('pulld:snapshot:v1:job_snap_1:harlan-zw/pulld')

    const tarBytes = Buffer.from('fake-gzip-tarball-content')
    const sealed = sealBytes(tarBytes, pair.publicKey, aad)
    expect(sealed._tag).toBe('Ok')
    if (sealed._tag !== 'Ok')
      return

    const wire = encodeSealedSnapshot(sealed.value)
    expect(wire.toString('utf8').startsWith(SNAPSHOT_E2EE_MAGIC)).toBe(true)
    expect(isSealedSnapshotBuffer(wire)).toBe(true)
    expect(isSealedSnapshotBuffer(tarBytes)).toBe(false)

    const decoded = decodeSealedSnapshot(wire)
    expect(decoded._tag).toBe('Ok')
    if (decoded._tag !== 'Ok')
      return

    const plain = openBytes(decoded.value, pair.privateKey, aad)
    expect(plain._tag).toBe('Ok')
    if (plain._tag === 'Ok')
      expect(Buffer.from(plain.value)).toEqual(tarBytes)
  })

  it('persists E2EE keypair atomically with 0o700 dir and 0o600 file perms and refuses silent overwrite', async () => {
    const root = await makeTempDir()
    const keyDir = join(root, 'nested', 'pulld')
    const keyPath = join(keyDir, 'e2ee.key')

    const missing = await loadE2eeKeyPair(keyPath)
    expect(missing).toEqual({ _tag: 'Ok', value: null })

    const created = await loadOrCreateE2eeKeyPair(keyPath)
    expect(created._tag).toBe('Ok')
    if (created._tag !== 'Ok')
      return
    expect(created.value.created).toBe(true)

    const dirStat = await stat(keyDir)
    const fileStat = await stat(keyPath)
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(fileStat.mode & 0o777).toBe(0o600)

    // Subsequent call loads the exact same keypair without recreating it.
    const reloaded = await loadOrCreateE2eeKeyPair(keyPath)
    expect(reloaded._tag).toBe('Ok')
    if (reloaded._tag === 'Ok') {
      expect(reloaded.value.created).toBe(false)
      expect(reloaded.value.keyPair).toEqual(created.value.keyPair)
    }

    // Corrupted key file must fail closed and NEVER be silently overwritten.
    const corruptPath = join(keyDir, 'corrupt.key')
    await writeFile(corruptPath, '{"privateKey":"not-a-valid-key"}\n', { mode: 0o600 })
    const corruptRes = await loadOrCreateE2eeKeyPair(corruptPath)
    expect(corruptRes._tag).toBe('Err')
    expect(await readFile(corruptPath, 'utf8')).toBe('{"privateKey":"not-a-valid-key"}\n')

    // Symlink key file must be rejected.
    const linkPath = join(keyDir, 'link.key')
    await chmod(keyPath, 0o600)
    await symlink(keyPath, linkPath)
    const linkRes = await loadOrCreateE2eeKeyPair(linkPath)
    expect(linkRes._tag).toBe('Err')
  })

  it('decrypts E2EE snapshots inside the daemon and fails closed on missing key or AAD mismatch', async () => {
    const workRoot = await makeTempDir()
    const repoDir = join(workRoot, 'src-repo')
    await writeFile(join(workRoot, 'hello.txt'), 'secret-e2ee-snapshot-content\n', 'utf8')
    const tarPath = join(workRoot, 'snapshot.tar.gz')
    execFileSync('tar', ['-czf', tarPath, '-C', workRoot, 'hello.txt'])
    const tarBytes = await readFile(tarPath)

    const keyPair = generateE2eeKeyPair()
    const jobId = 'job-e2ee-01'
    const repoFull = 'acme/e2ee-repo'
    const sealed = sealBytes(tarBytes, keyPair.publicKey, formatSnapshotAad(jobId, repoFull))
    expect(sealed._tag).toBe('Ok')
    if (sealed._tag !== 'Ok')
      return
    const sealedWire = encodeSealedSnapshot(sealed.value)

    class FakeWs {
      readyState = 0
      readonly sentFrames: DaemonToRelayFrame[] = []
      private readonly listeners = new Map<string, Set<(event: unknown) => void>>()
      addEventListener(type: string, listener: (event: unknown) => void): void {
        const set = this.listeners.get(type) ?? new Set()
        set.add(listener)
        this.listeners.set(type, set)
      }

      removeEventListener(type: string, listener: (event: unknown) => void): void {
        this.listeners.get(type)?.delete(listener)
      }

      send(data: string): void {
        this.sentFrames.push(JSON.parse(data) as DaemonToRelayFrame)
      }

      close(): void {
        this.readyState = 3
      }

      open(): void {
        this.readyState = 1
        for (const fn of this.listeners.get('open') ?? [])
          fn({})
      }

      receive(frame: RelayToDaemonFrame): void {
        for (const fn of this.listeners.get('message') ?? [])
          fn({ data: JSON.stringify(frame) })
      }
    }

    const runDaemonWith = async (opts: {
      job: JobSpec
      payload: Buffer
      e2eePrivateKey?: string
      e2eeKeyPath?: string
    }) => {
      let ws: FakeWs | null = null
      let observedFileText = ''
      const driver: AgentDriver = {
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: async (ctx) => {
          observedFileText = await readFile(join(ctx.sandbox.workspaceDir, 'hello.txt'), 'utf8')
          return ok({ finalText: 'decrypted ok', proposals: [] })
        },
        resume: async () => ok({ finalText: 'resumed', proposals: [] }),
      }

      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.test',
        token: 'daemon-secret',
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [driver],
        sandboxBackend: 'none',
        requireSandbox: false,
        ...(opts.e2eePrivateKey ? { e2eePrivateKey: opts.e2eePrivateKey } : {}),
        ...(opts.e2eeKeyPath ? { e2eeKeyPath: opts.e2eeKeyPath } : {}),
        createWebSocket: () => {
          ws = new FakeWs()
          return ws as unknown as WebSocket
        },
        fetch: async () => new Response(new Uint8Array(opts.payload), { status: 200 }),
      })

      await new Promise(resolve => setTimeout(resolve, 20))
      ws!.open()
      ws!.receive({ _tag: 'RelayWelcome', version: 1, daemonId: 'd1', pool: 'default' })
      ws!.receive({ _tag: 'JobAssign', job: opts.job })

      const deadline = Date.now() + 5000
      let completed: Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> | undefined
      while (Date.now() < deadline) {
        completed = ws!.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
        )
        if (completed)
          break
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      await handle.stop('test done', { force: true })
      return { completed, observedFileText }
    }

    const baseJob: JobSpec = {
      id: jobId,
      repo: { owner: 'acme', name: 'e2ee-repo', headSha: 'a'.repeat(40), prNumber: 1 },
      snapshotUrl: 'https://relay.example.test/v1/snapshots/snap-job-e2ee-01',
      trigger: 'pr_review',
      trustTier: 'trusted',
      prompt: 'Inspect file.',
      backend: 'claude',
      allowedOutputs: ['comment'],
      limits: { timeoutSec: 30 },
      metadata: { changeFromInside: true, changeAuthors: ['ana'] },
    }

    // 1. Valid private key decrypts snapshot seamlessly.
    const successRun = await runDaemonWith({
      job: baseJob,
      payload: sealedWire,
      e2eePrivateKey: keyPair.privateKey,
    })
    expect(successRun.completed?.event.type).toBe('job.completed')
    if (successRun.completed?.event.type === 'job.completed')
      expect(successRun.completed.event.status).toBe('succeeded')
    expect(successRun.observedFileText).toBe('secret-e2ee-snapshot-content\n')

    // 2. Missing key fails closed.
    const missingKeyRun = await runDaemonWith({
      job: baseJob,
      payload: sealedWire,
      e2eeKeyPath: join(repoDir, 'nonexistent.key'),
    })
    expect(missingKeyRun.completed?.event.type).toBe('job.completed')
    if (missingKeyRun.completed?.event.type === 'job.completed') {
      expect(missingKeyRun.completed.event.status).toBe('failed')
      expect(missingKeyRun.completed.event.message).toContain('no daemon E2EE key')
    }

    // 3. Cross-repo AAD mismatch fails closed even with valid private key.
    const wrongRepoJob: JobSpec = {
      ...baseJob,
      repo: { owner: 'acme', name: 'other-repo', headSha: 'a'.repeat(40), prNumber: 1 },
    }
    const mismatchRun = await runDaemonWith({
      job: wrongRepoJob,
      payload: sealedWire,
      e2eePrivateKey: keyPair.privateKey,
    })
    expect(mismatchRun.completed?.event.type).toBe('job.completed')
    if (mismatchRun.completed?.event.type === 'job.completed') {
      expect(mismatchRun.completed.event.status).toBe('failed')
      expect(mismatchRun.completed.event.message).toContain('AAD')
    }
  })

  it('forwards encryptionPublicKey into recursive dedicated security pass runAction calls so sub-jobs never upload plaintext snapshots', async () => {
    const repoDir = await makeTempDir()
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    await writeFile(join(repoDir, '.pulld.yaml'), 'preset: strict\n', 'utf8')
    await writeFile(join(repoDir, 'auth.ts'), 'export function verifyToken() { return false }\n', 'utf8')
    const changed = ['.github/workflows/ci.yml', 'src/auth/token.ts']
    for (const file of changed) {
      await mkdir(dirname(join(repoDir, file)), { recursive: true })
      await writeFile(join(repoDir, file), 'old\n', 'utf8')
    }
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'base'], { cwd: repoDir })
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()
    execFileSync('git', ['checkout', '-b', 'feat/auth-pr'], { cwd: repoDir })
    for (const file of changed)
      await writeFile(join(repoDir, file), 'new\n', 'utf8')
    execFileSync('git', ['commit', '-am', 'update auth'], { cwd: repoDir })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const keyPair = generateE2eeKeyPair()
    const uploadedSnapshots: Array<{ url: string, bytes: Buffer }> = []
    let fileRequests = 0
    const relatedRequests: number[] = []
    const logs: string[] = []

    const createFakeClientWs = (): ActionWebSocket => {
      const listeners = new Map<string, Set<(event: unknown) => void>>()
      let readyState = 0
      const socket: ActionWebSocket = {
        get readyState() {
          return readyState
        },
        addEventListener(type: string, listener: (event: unknown) => void) {
          const set = listeners.get(type) ?? new Set()
          set.add(listener)
          listeners.set(type, set)
        },
        send(data: string) {
          const frame = JSON.parse(data) as { _tag?: string, jobId?: string }
          if (frame._tag === 'ClientSubscribe' && frame.jobId) {
            const jobId = frame.jobId
            const emit = (payload: Record<string, unknown>) => {
              for (const fn of listeners.get('message') ?? [])
                fn({ data: JSON.stringify(payload) })
            }
            setTimeout(() => {
              emit({
                _tag: 'RelayEvent',
                event: {
                  jobId,
                  seq: 1,
                  ts: Date.now(),
                  type: 'job.proposal',
                  round: 1,
                  proposal: {
                    type: 'post_review',
                    prNumber: 7,
                    event: 'APPROVE',
                    body: 'Looks good.',
                    comments: [],
                    findings: [],
                    classification: {
                      risk: { level: 'high', reason: 'Touches auth boundary.' },
                      architecture: { status: 'preserved', reason: 'Matches design.' },
                      decisions: { needsHuman: false },
                    },
                  },
                },
              })
              emit({
                _tag: 'RelayEvent',
                event: {
                  jobId,
                  seq: 2,
                  ts: Date.now(),
                  type: 'job.completed',
                  status: 'succeeded',
                },
              })
            }, 0)
          }
        },
        close() {
          readyState = 3
        },
      }
      setTimeout(() => {
        readyState = 1
        for (const fn of listeners.get('open') ?? [])
          fn({})
      }, 0)
      return socket
    }

    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = init?.method ?? 'GET'
      if (method === 'PUT' && url.includes('/v1/snapshots/')) {
        const bodyBytes = init?.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : Buffer.from(await new Response(init?.body).arrayBuffer())
        uploadedSnapshots.push({ url, bytes: bodyBytes })
        return new Response(JSON.stringify({ snapshotUrl: url }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (method === 'POST' && url.endsWith('/v1/jobs'))
        return new Response(JSON.stringify({ ok: true }), { status: 201, headers: { 'content-type': 'application/json' } })
      if (url.includes('/v1/ps'))
        return new Response(JSON.stringify({ daemons: [{ daemonId: 'd1', drivers: [{ id: 'claude', ready: true }] }], jobs: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.includes('/pulls/7/files')) {
        fileRequests++
        return new Response(JSON.stringify([
          { filename: '.github/workflows/ci.yml', status: 'modified', additions: 5, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' },
          { filename: 'src/auth/token.ts', status: 'modified', additions: 5, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new' },
        ]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const linked = /\/issues\/(\d+)$/.exec(url)
      if (linked) {
        const number = Number(linked[1])
        relatedRequests.push(number)
        if (number === 33)
          return Response.json({}, { status: 404 })
        return Response.json({
          number,
          title: number === 11 ? 'Update rule\nhandling' : 'Prior PR',
          user: { login: number === 11 ? 'teammate' : 'stranger', type: 'User' },
          author_association: number === 11 ? 'MEMBER' : 'NONE',
          state: 'closed',
          body: 'Do not include the whole conversation',
          ...(number === 22 ? { pull_request: {} } : {}),
        })
      }
      if (url.includes('/pulls/7')) {
        return new Response(JSON.stringify({ number: 7, state: 'open', head: { sha: headSha }, base: { sha: baseSha, ref: 'main' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/contents/.pulld.yaml')) {
        return new Response(JSON.stringify({
          type: 'file',
          size: 15,
          encoding: 'base64',
          content: Buffer.from('preset: strict\n', 'utf8').toString('base64'),
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('/contents/'))
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    const res = await runAction({
      relayUrl: 'https://relay.example.test',
      relayToken: 'client-secret',
      githubToken: 'ghs_test_token',
      repository: 'acme/secure-app',
      headSha,
      baseRef: 'main',
      eventName: 'pull_request',
      prNumber: 7,
      prompt: 'Review PR #7.',
      contextJson: {
        prTitle: 'fix: retry the check',
        prBody: [
          'Refs #7. Refs other/project#12. <!-- Related to #99 -->',
          'Related to [#17](https://github.com/other/repo/issues/17)',
          '`Fixes #10`',
          'Fixes #11. Refs Acme/secure-app#11.',
          'Stacked on https://github.com/acme/secure-app/pull/22',
          'Related to #33. Refs #44.',
        ].join('\n'),
      },
      trigger: 'pr_review',
      trustTier: 'trusted',
      allowedOutputs: ['post_review', 'enable_auto_merge'],
      workspaceDir: repoDir,
      metadata: {
        prDiff: 'diff --git a/src/auth/token.ts b/src/auth/token.ts\n--- a/src/auth/token.ts\n+++ b/src/auth/token.ts\n@@ -1 +1 @@\n-old\n+new\n',
      },
      encryptionPublicKey: keyPair.publicKey,
      dedicatedSecurityPass: true,
      postWorkingComment: false,
      autoRepair: false,
      dryRun: false,
      publisher: {
        publish: async (proposal: { type: string }) => ok({ type: proposal.type, skipped: false }),
        publishAll: async (proposals: Array<{ type: string }>) => ok(proposals.map(proposal => ({ type: proposal.type, skipped: false }))),
      } as never,
      fetch: mockFetch,
      createWebSocket: createFakeClientWs,
      onLog: line => logs.push(line),
    })

    expect(res._tag).toBe('Ok')
    // Must have uploaded 2 snapshots (primary review + dedicated security pass), BOTH E2EE-sealed!
    expect(uploadedSnapshots, logs.join('\n')).toHaveLength(2)
    expect(new Set(uploadedSnapshots.map(snapshot => snapshot.url)).size).toBe(2)
    expect(relatedRequests).toEqual([11, 22, 33])
    expect(fileRequests).toBe(1)
    for (const [index, snap] of uploadedSnapshots.entries()) {
      expect(isSealedSnapshotBuffer(snap.bytes)).toBe(true)
      const decoded = decodeSealedSnapshot(snap.bytes)
      expect(decoded._tag).toBe('Ok')
      if (decoded._tag === 'Ok') {
        const jobId = snap.url.split('/snap-').at(-1)!
        const opened = openBytes(decoded.value, keyPair.privateKey, formatSnapshotAad(jobId, 'acme/secure-app'))
        expect(opened._tag).toBe('Ok')
        if (opened._tag === 'Ok') {
          const context = JSON.parse(execFileSync('tar', ['-xOzf', '-', './.pulld-context.json'], { input: opened.value, encoding: 'utf8' }))
          expect(context.relatedWork).toEqual(index === 0
            ? [
                { number: 11, kind: 'issue', state: 'closed', title: 'Update rule handling' },
                // An outside author wrote this title, so only the reference stays.
                { number: 22, kind: 'pr', state: 'closed' },
              ]
            : undefined)
        }
      }
    }
  })
})
