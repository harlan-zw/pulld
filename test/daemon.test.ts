import type { AgentDriver, DriverRunContext, VerifyFeedback } from '../src/drivers/types.ts'
import type { DaemonProfile, PulldPlugin } from '../src/profile.ts'
import type { DaemonToRelayFrame, JobSpec, RelayToDaemonFrame, SafeOutputType } from '../src/protocol.ts'
import type { TaskFailure } from '../src/types.ts'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { requestControl } from '../src/control.ts'
import { RATE_LIMIT_COOLDOWN_MS, startPulldDaemon, stripSandboxPathsFromSummary } from '../src/daemon.ts'
import { createCodexDriver } from '../src/drivers/codex.ts'
import { createRefusals, readRefusal, refuseOpenCode } from '../src/job-refusal.ts'
import { DEFAULT_DAEMON_PROFILE, definePulldPlugin } from '../src/profile.ts'
import { err, ok } from '../src/types.ts'

class MockWebSocket {
  readonly url: string
  readyState = 0
  readonly sentFrames: DaemonToRelayFrame[] = []
  closedWith: { code?: number, reason?: string } | null = null
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  constructor(url: string) {
    this.url = url
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener)
  }

  send(data: string): void {
    this.sentFrames.push(JSON.parse(data) as DaemonToRelayFrame)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = {
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    }
    this.dispatch('close', { code, reason })
  }

  open(): void {
    this.readyState = 1
    this.dispatch('open', {})
  }

  receiveFromRelay(frame: RelayToDaemonFrame): void {
    this.dispatch('message', { data: JSON.stringify(frame) })
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      listener(event)
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job-daemon-01',
    repo: {
      owner: 'acme',
      name: 'app',
      headSha: '1234567890abcdef',
      prNumber: 7,
    },
    trigger: overrides.allowedOutputs?.includes('post_review') ? 'pr_review' : 'repair',
    trustTier: 'trusted',
    prompt: 'Fix the failing unit test.',
    backend: 'claude',
    allowedOutputs: ['comment', 'propose_patch'],
    limits: {
      timeoutSec: 30,
      maxVerifyRounds: 2,
    },
    ...overrides,
  }
}

describe('startPulldDaemon', () => {
  it.each(['login', 'key', 'busy fallback'] as const)('reserves Codex capacity before claiming simultaneous reviews with a %s', async (auth) => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-admission-'))
    const ws = new MockWebSocket('ws://localhost')
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let limited = false
    const driver = (id: 'codex' | 'claude'): AgentDriver => ({
      ...(id === 'codex' ? createCodexDriver({ env: auth === 'key' ? { CODEX_API_KEY: 'test' } : {} }) : {}),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      id,
      probe: async () => ({ kind: id, id, ready: true }),
      run: async () => {
        if (id === 'claude' && auth === 'busy fallback') {
          limited = true
          return err({ _tag: 'Capacity', message: 'Claude reached its plan limit.', limitConfirmed: true })
        }
        await gate
        return ok({ finalText: '', proposals: [] })
      },
    })
    const handle = startPulldDaemon({
      controlSocketPath: join(dir, 'control.sock'),
      relayUrl: 'https://relay.example.com',
      token: 'test',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 4, driverOrder: ['codex', 'claude'], lanes: { review: { maxConcurrency: 4 } } },
      drivers: [driver('codex'), driver('claude')],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    const assign = (id: string, backend: JobSpec['backend']) => ws.receiveFromRelay({
      _tag: 'JobAssign',
      job: makeJob({ id, backend, allowedOutputs: ['post_review'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
    })
    const claimed = () => ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' && f.event.type === 'job.claimed' ? [[f.jobId, f.event.backend]] : [])
    try {
      await handle.controlReady
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      assign('first', 'auto')
      assign('second', 'auto')
      if (auth === 'busy fallback') {
        await waitFor(() => limited)
        release()
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'second' && f.event.type === 'job.completed'))
        expect(claimed()).toEqual([['first', 'codex'], ['second', 'claude'], ['second', 'codex']])
        return
      }
      assign('pinned', 'codex')
      await waitFor(() => claimed().length + ws.sentFrames.filter(f => f._tag === 'DaemonJobRejected').length === 3)
      if (auth === 'login') {
        expect(claimed()).toEqual([['first', 'codex'], ['second', 'claude']])
        expect(ws.sentFrames).toContainEqual({ _tag: 'DaemonJobRejected', jobId: 'pinned', reason: 'at_capacity', lane: 'review', jobOnly: true })
      }
      else {
        expect(claimed()).toEqual([['first', 'codex'], ['second', 'codex'], ['pinned', 'codex']])
      }
      release()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'first' && f.event.type === 'job.completed'))
      assign('next', 'codex')
      await waitFor(() => claimed().some(([id]) => id === 'next'))
    }
    finally {
      release()
      await handle.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('replays whole review runs across repositories without limiting dispatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-budget-'))
    const socket = join(dir, 'control.sock')
    const ws = new MockWebSocket('ws://localhost')
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'test',
      env: {},
      controlSocketPath: socket,
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [{
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: async ctx => ok({
          finalText: 'Complete',
          proposals: [],
          ...(ctx.job.trigger === 'repair' ? {} : { usage: { inputTokens: 9, cachedInputTokens: 4, outputTokens: 3, costUsd: null } }),
        }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      }],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      await handle.controlReady
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      async function assign(id: string, name: string, run: string, trigger: JobSpec['trigger'] = 'pr_review', headSha = makeJob().repo.headSha) {
        const job = makeJob({
          id,
          trigger,
          repo: { ...makeJob().repo, name, headSha },
          metadata: { reviewRunId: run },
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        })
        ws.receiveFromRelay({ _tag: 'JobAssign', job })
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === id && f.event.type === 'job.completed'))
      }
      await assign('primary-a', 'first', 'run-1')
      await assign('primary-b', 'second', 'run-1')
      await assign('security-a', 'first', 'run-1')
      await assign('repair-a', 'first', 'run-1', 'repair')
      const preview = async (limit: number) => {
        let output = ''
        const code = await runCli(['status', '--socket', socket, '--review-budget', String(limit), '--json'], {
          env: {},
          stdout: (text) => { output += text },
          stderr: () => {},
        })
        expect(code).toBe(0)
        return JSON.parse(output).reviewBudget
      }
      expect(await preview(2)).toMatchObject({
        limit: 2,
        starts: 4,
        runs: 2,
        wouldDefer: 1,
        startsThatFit: 1,
        providers: { claude: { starts: 4, missingUsage: 1, inputTokens: 27, cachedInputTokens: 12, outputTokens: 9 } },
      })
      await assign('new-run', 'first', 'run-2')
      expect((await preview(2)).pullRequests).toEqual({ observed: 2, anyRunFits: 2, lastRunFits: 2 })
      expect((await preview(4)).pullRequests).toEqual({ observed: 2, anyRunFits: 2, lastRunFits: 1 })
      expect(await preview(0)).toMatchObject({ starts: 5, runs: 3, wouldDefer: 3, startsThatFit: 0 })
      expect(await preview(5)).toMatchObject({ starts: 5, runs: 3, wouldDefer: 0, startsThatFit: 5 })
      let text = ''
      const relay = vi.fn(async () => Response.json({}))
      expect(await runCli(['status', '--socket', socket, '--review-budget', '2'], {
        env: { PULLD_RELAY_URL: 'https://relay.example.com' },
        fetch: relay,
        stdout: (chunk) => { text += chunk },
      })).toBe(0)
      expect(relay).not.toHaveBeenCalled()
      expect(text).toContain('5 provider starts across 3 runs')
      expect(text).toContain('Runs that would wait: 1')
      expect(text).toContain('PRs observed 2 · Any run fits 2 · Last observed run fits 2')
      expect(text).toContain('Same head')
      await assign('new-head', 'first', 'run-3', 'pr_review', 'd'.repeat(40))
      await assign('retry-new-head', 'FIRST', 'run-4', 'pr_review', 'D'.repeat(40))
      await assign('late-repair', 'first', 'run-1', 'repair')
      await assign('previous-head', 'first', 'run-5')
      expect(await preview(2)).toMatchObject({
        starts: 9,
        runs: 6,
        pullRequests: { observed: 2, anyRunFits: 2, lastRunFits: 1 },
        byRevision: {
          firstObserved: { runs: 2, starts: 5, missingUsage: 2, inputTokens: 27, cachedInputTokens: 12, outputTokens: 9 },
          newHead: { runs: 1, starts: 1, missingUsage: 0, inputTokens: 9 },
          sameHead: { runs: 3, starts: 3, missingUsage: 0, inputTokens: 27 },
          unlinked: { runs: 0, starts: 0 },
        },
      })
      expect(await requestControl({ path: socket, command: 'status', args: { reviewBudget: -1 } })).toMatchObject({ _tag: 'Err' })
    }
    finally {
      await handle.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('completes DaemonHello handshake, responds to RelayPing, scrubs outputs, and runs multi-round verify loop', async () => {
    const sockets: MockWebSocket[] = []
    const resumeCalls: Array<{ sessionId: string, feedback: VerifyFeedback, round: number }> = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async (ctx: DriverRunContext) => {
        ctx.onEvent({
          type: 'agent.log',
          stream: 'thought',
          summary: 'Inspecting /home/harlan-secret/repo with token sk-ant-api03-supersecret12345',
        })
        return ok({
          sessionId: 'sess-round-1',
          finalText: 'Proposed patch round 1',
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
          proposals: [
            {
              type: 'propose_patch',
              title: 'Fix test with ghp_1234567890abcdef1234567890abcdef',
              body: 'Patched in /home/harlan-secret/work',
              diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new',
            },
          ],
        })
      },
      resume: async (ctx: DriverRunContext, sessionId: string, feedback: VerifyFeedback) => {
        resumeCalls.push({ sessionId, feedback, round: ctx.round })
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: 'Applying fix after failed verify check',
        })
        return ok({
          sessionId,
          finalText: 'Proposed patch round 2',
          usage: { inputTokens: 80, outputTokens: 40, costUsd: 0.02 },
          proposals: [
            {
              type: 'propose_patch',
              title: 'Fix test round 2',
              body: 'Fixed assertion failure',
              diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+fixed',
            },
          ],
        })
      },
    }

    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      concurrency: 3,
      models: { claude: 'claude-sonnet-4-6' },
      privateDetails: ['/home/harlan-secret'],
    }

    const dir = await mkdtemp(join(tmpdir(), 'pulld-resume-'))
    const socket = join(dir, 'control.sock')
    const handle = startPulldDaemon({
      controlSocketPath: socket,
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret-token',
      daemonId: 'daemon-test-1',
      hostname: 'devbox',
      profile,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      expect(sockets).toHaveLength(1)
      const ws = sockets[0]!
      expect(ws.url).toBe('wss://relay.example.com/ws/daemon')

      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello).toEqual({
        _tag: 'DaemonHello',
        version: 1,
        token: 'daemon-secret-token',
        daemonId: 'daemon-test-1',
        instanceId: expect.any(String),
        hostname: 'devbox',
        maxConcurrency: 3,
        drivers: [{ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }],
        activeJobIds: [],
        pausedLanes: [],
      })

      ws.receiveFromRelay({ _tag: 'RelayPing', ts: 123456 })
      expect(ws.sentFrames.find(f => f._tag === 'DaemonPong')).toEqual({
        _tag: 'DaemonPong',
        ts: 123456,
      })

      const job = makeJob({ trigger: 'pr_review' })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      // Wait for round 1 proposal to be emitted
      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 1,
        ),
      )

      const eventsRound1 = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> => f._tag === 'DaemonEvent')
        .map(f => f.event)

      expect(eventsRound1[0]).toEqual({
        type: 'job.claimed',
        daemonId: 'daemon-test-1',
        backend: 'claude',
        model: 'claude-sonnet-4-6',
        checksEarlier: true,
        asksEarlier: true,
      })

      const firstLog = eventsRound1.find(e => e.type === 'agent.log')
      expect(firstLog).toEqual({
        type: 'agent.log',
        stream: 'thought',
        summary: 'Inspecting [REDACTED_PRIVATE]/repo with token sk-ant-***',
      })

      const firstProposalEvent = eventsRound1.find(e => e.type === 'job.proposal')
      expect(firstProposalEvent?.type).toBe('job.proposal')
      if (firstProposalEvent?.type === 'job.proposal' && firstProposalEvent.proposal.type === 'propose_patch') {
        expect(firstProposalEvent.proposal.title).toBe('Fix test with ghp_***')
        expect(firstProposalEvent.proposal.body).toBe('Patched in [REDACTED_PRIVATE]/work')
      }

      // Send failed verification feedback for round 1 -> triggers driver.resume()
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 1,
        passed: false,
        outputTail: 'AssertionError: expected fixed',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 2,
        ),
      )

      expect(resumeCalls).toHaveLength(1)
      expect(resumeCalls[0]).toEqual({
        sessionId: 'sess-round-1',
        round: 2,
        feedback: expect.objectContaining({
          round: 1,
          maxRounds: 2,
          passed: false,
          outputTail: 'AssertionError: expected fixed',
        }),
      })
      expect(resumeCalls[0]!.feedback.remainingSec).toBeGreaterThanOrEqual(0)

      // Send passing verification feedback for round 2 -> completes with succeeded
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 2,
        passed: true,
        outputTail: 'All tests passed',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
        ),
      )

      const completed = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
      )
      expect(completed?.event).toEqual({
        type: 'job.completed',
        status: 'succeeded',
        usage: {
          inputTokens: 180,
          outputTokens: 90,
          costUsd: 0.03,
        },
        ruleFiles: [],
      })
      expect(handle.activeJobIds()).toEqual([])
      await handle.controlReady
      expect(await requestControl({ path: socket, command: 'status', args: { reviewBudget: 1 } })).toMatchObject({
        value: { reviewBudget: { starts: 2, runs: 1, wouldDefer: 1 } },
      })
    }
    finally {
      await handle.stop('test complete')
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('aborts an in-flight job cleanly on JobCancel', async () => {
    const sockets: MockWebSocket[] = []
    let aborted = false
    let startedResolve = (): void => {}
    const startedPromise = new Promise<void>((resolve) => {
      startedResolve = resolve
    })

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        ctx.signal.addEventListener('abort', () => {
          aborted = true
        })
        startedResolve()
        return new Promise((resolve) => {
          ctx.signal.addEventListener('abort', () => {
            resolve(err({ _tag: 'Transient', message: 'Aborted' }))
          })
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'ws://127.0.0.1:8787',
      token: 'tok',
      daemonId: 'daemon-cancel',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const job = makeJob({ id: 'job-cancel-99', limits: { timeoutSec: 60 } })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      await startedPromise
      expect(handle.activeJobIds()).toEqual(['job-cancel-99'])

      ws.receiveFromRelay({
        _tag: 'JobCancel',
        jobId: 'job-cancel-99',
        reason: 'User cancelled run',
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
        ),
      )

      expect(aborted).toBe(true)
      const completed = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
      )
      expect(completed?.event).toEqual({
        type: 'job.completed',
        status: 'cancelled',
        message: 'User cancelled run',
      })
      await waitFor(() => handle.activeJobIds().length === 0)
    }
    finally {
      await handle.stop()
    }
  })

  it.each([
    ['waited and is cancelled when a machine takes it', { waited: 60_000, cancel: true, runs: false }],
    ['waited and nobody cancels', { waited: 60_000, cancel: false, runs: true }],
    ['did not wait', { waited: 100, cancel: false, runs: true }],
  ])('starts the agent only for a review somebody still needs (%s)', async (_name, { waited, cancel, runs }) => {
    const sockets: MockWebSocket[] = []
    let startedAt: number | undefined
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async () => {
        startedAt = Date.now()
        return err({ _tag: 'Permanent', message: 'done' })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const handle = startPulldDaemon({
      relayUrl: 'ws://127.0.0.1:8787',
      token: 'tok',
      daemonId: 'daemon-late',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-late', metadata: { queuedAt: Date.now() - waited } }) })
      const sent = (type: string) => ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' && f.event.type === type ? [f.event] : [])
      await waitFor(() => sent('job.claimed').length > 0)
      const claimedAt = Date.now()
      if (cancel) {
        // GitHub needs a moment to answer.
        await new Promise(resolve => setTimeout(resolve, 500))
        ws.receiveFromRelay({ _tag: 'JobCancel', jobId: 'job-late', reason: 'The pull request is closed.' })
      }
      await waitFor(() => sent('job.completed').length > 0, 8_000)
      expect(startedAt !== undefined).toBe(runs)
      if (cancel)
        expect(sent('job.completed')).toMatchObject([{ status: 'cancelled', message: 'The pull request is closed.' }])
      else
        expect(startedAt! - claimedAt >= 2_000).toBe(waited > 10_000)
    }
    finally {
      await handle.stop()
    }
  }, 15_000)

  it('enforces plugin.authorizeJob rejection and plugin.filterProposal mutation', async () => {
    const sockets: MockWebSocket[] = []
    const runSpy = vi.fn(async () =>
      ok({
        finalText: 'done',
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 7,
            body: 'Original review body',
          },
          {
            type: 'create_issue' as const,
            title: 'Should be dropped',
            body: 'Drop me',
          },
        ],
      }),
    )

    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: runSpy,
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const plugin: PulldPlugin = definePulldPlugin({
      name: 'test-policy-plugin',
      profileOverride: {
        driverOrder: ['codex', 'claude'],
      },
      authorizeJob: (job) => {
        if (job.repo.owner === 'blocked-org')
          return err({ _tag: 'Authorization', message: 'Repository blocked by plugin policy.' })
        return ok(undefined)
      },
      filterProposal: (proposal) => {
        if (proposal.type === 'create_issue')
          return ok(null)
        if (proposal.type === 'comment') {
          return ok({
            ...proposal,
            body: `${proposal.body}\n\n— Signed by test-policy-plugin`,
          })
        }
        return ok(proposal)
      },
    })

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-plugin',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: false, detail: 'missing auth' }),
          run: async () => err({ _tag: 'Permanent', message: 'should not run' }),
          resume: async () => err({ _tag: 'Permanent', message: 'should not run' }),
        },
        driver,
      ],
      plugin,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // 1. Blocked repo rejected by plugin.authorizeJob without running driver
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-denied-01',
          backend: 'auto',
          repo: { owner: 'blocked-org', name: 'secret', headSha: 'abcdef1234567' },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-denied-01' && f.event.type === 'job.completed',
        ),
      )

      expect(runSpy).not.toHaveBeenCalled()
      const deniedEvent = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-denied-01' && f.event.type === 'job.completed',
      )
      expect(deniedEvent?.event).toEqual({
        type: 'job.completed',
        status: 'failed',
        message: 'Repository blocked by plugin policy.',
      })

      // 2. Allowed repo runs ready driver (codex via failover/override) and applies filterProposal
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-allowed-02',
          backend: 'auto',
          allowedOutputs: ['comment', 'create_issue'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-allowed-02' && f.event.type === 'job.completed',
        ),
      )

      expect(runSpy).toHaveBeenCalledTimes(1)
      const allowedProposals = ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-allowed-02' && f.event.type === 'job.proposal',
      )
      expect(allowedProposals).toHaveLength(1)
      expect(allowedProposals[0]?.event).toEqual({
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'comment',
          target: 'pr',
          number: 7,
          body: 'Original review body\n\n— Signed by test-policy-plugin',
        },
      })
    }
    finally {
      await handle.stop()
    }
  })

  it('resolves driver models with precedence: job.model > PULLD_<DRIVER>_MODEL > job.modelTier > profile.models > provider default', async () => {
    const sockets: MockWebSocket[] = []
    const observedRuns: Array<{ jobId: string, driverId: string, model: string | undefined }> = []
    const logs: string[] = []

    const makeDriver = (id: AgentDriver['id']): AgentDriver => ({
      id,
      probe: async () => ({ kind: id, id, ready: true }),
      run: async (ctx: DriverRunContext) => {
        observedRuns.push({ jobId: ctx.job.id, driverId: id, model: ctx.model })
        return ok({ finalText: '', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    })

    const runScenario = async (
      scenario: {
        job: JobSpec
        profileModels?: DaemonProfile['models']
        env?: NodeJS.ProcessEnv
        drivers?: AgentDriver[]
      },
    ): Promise<{ claimedModel: string | undefined, driverModel: string | undefined }> => {
      const startIndex = sockets.length
      const startRunIndex = observedRuns.length
      const handle = startPulldDaemon({
        relayUrl: 'http://localhost:8787',
        token: 'tok',
        daemonId: `daemon-tier-${scenario.job.id}`,
        profile: {
          ...DEFAULT_DAEMON_PROFILE,
          driverOrder: ['claude', 'codex'],
          models: scenario.profileModels ?? {},
        },
        drivers: scenario.drivers ?? [makeDriver('claude'), makeDriver('codex')],
        env: scenario.env ?? {},
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      try {
        const ws = sockets[startIndex]!
        ws.open()
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
        ws.receiveFromRelay({ _tag: 'JobAssign', job: scenario.job })
        await waitFor(() =>
          ws.sentFrames.some(
            f => f._tag === 'DaemonEvent' && f.jobId === scenario.job.id && f.event.type === 'job.completed',
          ),
        )
        const claimed = ws.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.jobId === scenario.job.id && f.event.type === 'job.claimed',
        )
        const claimedModel = claimed?.event.type === 'job.claimed' ? claimed.event.model : undefined
        const driverModel = observedRuns[startRunIndex]?.model
        return { claimedModel, driverModel }
      }
      finally {
        await handle.stop()
      }
    }

    // 1. Explicit job.model beats PULLD_CLAUDE_MODEL, job.modelTier, and profile.models.
    const explicit = await runScenario({
      job: makeJob({ id: 'job-model-01', backend: 'claude', model: 'claude-explicit-1', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: { PULLD_CLAUDE_MODEL: 'claude-env-1', PULLD_MODEL: 'claude-global-1' },
    })
    expect(explicit).toEqual({ claimedModel: 'claude-explicit-1', driverModel: 'claude-explicit-1' })

    // 2. PULLD_<DRIVER>_MODEL beats job.modelTier and profile.models.
    const providerEnv = await runScenario({
      job: makeJob({ id: 'job-model-02', backend: 'claude', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: { PULLD_CLAUDE_MODEL: 'claude-env-override' },
    })
    expect(providerEnv).toEqual({ claimedModel: 'claude-env-override', driverModel: 'claude-env-override' })

    // 3. job.modelTier beats profile.models and maps per driver via resolveProviderModel.
    const claudeFast = await runScenario({
      job: makeJob({ id: 'job-model-03', backend: 'claude', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-1' },
      env: {},
    })
    expect(claudeFast).toEqual({ claimedModel: 'haiku', driverModel: 'haiku' })

    // 4. Multi-provider failover (backend: 'auto') does NOT leak global PULLD_MODEL into fallback codex driver.
    const failoverCodex = await runScenario({
      job: makeJob({ id: 'job-model-04', backend: 'auto', modelTier: 'fast', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      drivers: [
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: false }),
          run: async () => err({ _tag: 'Permanent', message: 'not ready' }),
          resume: async () => err({ _tag: 'Permanent', message: 'not ready' }),
        },
        makeDriver('codex'),
      ],
      env: { PULLD_MODEL: 'claude-should-not-leak' },
    })
    expect(failoverCodex).toEqual({ claimedModel: undefined, driverModel: undefined })

    // 5. When job.modelTier is unset, profile.models[driver.id] wins over tier default.
    const profileFallback = await runScenario({
      job: makeJob({ id: 'job-model-05', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      profileModels: { claude: 'claude-profile-pinned' },
      env: {},
    })
    expect(profileFallback).toEqual({ claimedModel: 'claude-profile-pinned', driverModel: 'claude-profile-pinned' })

    // 6. When both job.modelTier and profile.models are unset, resolves provider default (and handles invalid PULLD_MODEL_TIER gracefully).
    const defaultFlagship = await runScenario({
      job: makeJob({ id: 'job-model-06', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      env: {},
    })
    expect(defaultFlagship).toEqual({ claimedModel: 'opus', driverModel: 'opus' })

    // We ask for the family, and only the agent knows which model that is today. The comment must name that one.
    const naming = (...names: string[]): AgentDriver => ({
      ...makeDriver('claude'),
      run: async (ctx) => {
        names.forEach(name => ctx.onModel?.(name))
        return ok({ finalText: '', proposals: [] })
      },
    })
    const claims = async (id: string, driver: AgentDriver) => {
      const at = sockets.length
      await runScenario({ job: makeJob({ id, backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }), drivers: [driver], env: {} })
      return sockets[at]!.sentFrames.flatMap(f => f._tag === 'DaemonEvent' && f.event.type === 'job.claimed' ? [f.event.model] : [])
    }
    expect(await claims('job-model-named-01', naming('claude-opus-5-6', 'claude-opus-5-6'))).toEqual(['opus', 'claude-opus-5-6'])
    // A name that the relay would refuse stays out, because that would cost the job its event.
    expect(await claims('job-model-named-02', naming('', 'x'.repeat(129)))).toEqual(['opus'])

    const invalidEnvTier = await runScenario({
      job: makeJob({ id: 'job-model-07', backend: 'claude', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      env: { PULLD_MODEL_TIER: 'not-a-tier' },
    })
    expect(invalidEnvTier).toEqual({ claimedModel: undefined, driverModel: undefined })
    expect(logs.some(line => line.includes('Invalid model tier'))).toBe(true)

    const httpReview = await runScenario({
      job: makeJob({
        id: 'job-model-http',
        backend: 'auto',
        trustTier: 'untrusted',
        allowedOutputs: ['post_review'],
        modelTier: 'flagship',
      }),
      drivers: [makeDriver('http')],
      profileModels: { http: 'local-review-model' },
    })
    expect(httpReview).toEqual({ claimedModel: 'local-review-model', driverModel: 'local-review-model' })
  })

  it('strips sandbox paths and the login of a proxy from agent.log summaries before emitting over relay', async () => {
    expect(stripSandboxPathsFromSummary(
      'Read: /tmp/pulld-job-QlTxWk/workspace/src/action.ts',
      '/tmp/pulld-job-QlTxWk/workspace',
    )).toBe('Read: src/action.ts')
    expect(stripSandboxPathsFromSummary(
      'Glob: /tmp/pulld-job-QlTxWk/workspace and /tmp/pulld-job-QlTxWk/agent-config/hooks.json',
      '/tmp/pulld-job-QlTxWk/workspace',
    )).toBe('Glob: . and agent-config/hooks.json')
    expect(stripSandboxPathsFromSummary(
      'Bash: ls /tmp/pulld-job-QlTxWk && echo /tmp/pulld-job-QlTxWk2',
      '/tmp/pulld-job-QlTxWk/workspace',
    )).toBe('Bash: ls . && echo /tmp/pulld-job-QlTxWk2')

    const sockets: MockWebSocket[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: `Read: ${ctx.sandbox.workspaceDir}/src/action.ts`,
        })
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: `Glob: ${ctx.sandbox.workspaceDir}`,
        })
        ctx.onEvent({
          type: 'agent.log',
          stream: 'text',
          summary: 'The proxy is http://ana:p%40ss@proxy.local:3128, so ana:p@ss works. A password is needed.',
        })
        return ok({ finalText: '', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-strip-paths',
      env: { ...process.env, HTTPS_PROXY: 'http://ana:p%40ss@proxy.local:3128' },
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-strip-01', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })

      await waitFor(() =>
        ws.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-strip-01' && f.event.type === 'job.completed',
        ),
      )

      const logSummaries = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-strip-01' && f.event.type === 'agent.log',
        )
        .map(f => f.event.type === 'agent.log' ? f.event.summary : '')

      expect(logSummaries).toEqual([
        'Read: src/action.ts',
        'Glob: .',
        'The proxy is http://[REDACTED_PRIVATE]@proxy.local:3128, so [REDACTED_PRIVATE] works. A password is needed.',
      ])
    }
    finally {
      await handle.stop()
    }
  })

  it.each([
    { first: '{"proposals":[]}', recover: true },
    { first: '```pulld-proposals\n{"proposals":[]}\n```', recover: true },
    { first: '~~~pulld-proposals\n{ "proposals" : [ ] }\n~~~', recover: true },
    { first: '  ', recover: false },
    { first: '', recover: false },
    { first: '{"proposals": []}', recover: false, rateLimit: true },
    { first: 'A maintainer must choose the refund policy.', recover: false, interrupted: true },
    { first: '', recover: false, usedTool: true },
  ])('requires one complete review for the assigned PR before publishing ($first)', async ({ first, recover, rateLimit, interrupted, usedTool }) => {
    const ws = new MockWebSocket('ws://localhost')
    const attempts: DriverRunContext[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        attempts.push(ctx)
        const usage = { inputTokens: 3, outputTokens: 2, costUsd: null }
        if (rateLimit && attempts.length === 2)
          return err({ _tag: 'Capacity', message: 'Rate limited on retry.', usage })
        const finalText = attempts.length === 1 || !recover
          ? first
          : '{"proposals":[{"type":"post_review","event":"REQUEST_CHANGES","prNumber":7,"findings":[]}]}'
        ctx.onEvent({ type: 'agent.log', stream: 'text', summary: finalText.replace(/[\r\n]+/g, ' ') })
        if (usedTool)
          ctx.onEvent({ type: 'agent.log', stream: 'tool', summary: 'Ran build script.' })
        if (interrupted)
          return err({ _tag: 'Capacity', message: 'Interrupted after feedback.', limitConfirmed: true, usage })
        return ok({ finalText, proposals: [], usage })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-review',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['claude', 'http'] },
      drivers: [driver, { ...driver, id: 'http', probe: async () => ({ kind: 'http', id: 'http', ready: true }) }],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ backend: 'auto', trustTier: 'untrusted', allowedOutputs: ['post_review'] }),
      })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      // A limit after feedback moves a read-only review to the next provider.
      expect(attempts).toHaveLength(usedTool ? 1 : 2)
      const events = ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' ? [f.event] : [])
      const proposals = events.filter(e => e.type === 'job.proposal')
      expect(proposals.map(e => e.proposal)).toMatchObject(recover
        ? [{ type: 'post_review', prNumber: 7, event: 'REQUEST_CHANGES', findings: [] }]
        : [])
      expect(events.find(e => e.type === 'job.completed')).toMatchObject({
        status: recover ? 'succeeded' : 'failed',
        usage: usedTool ? { inputTokens: 3, outputTokens: 2 } : { inputTokens: 6, outputTokens: 4 },
      })
    }
    finally {
      await handle.stop()
    }
  })

  it.each(['trusted', 'untrusted'] as const)('puts the rules of the base in the prompt of a review that is %s', async (trustTier) => {
    const ws = new MockWebSocket('ws://localhost')
    let prompt = ''
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        prompt = ctx.systemPrompt
        return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] }] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-rules',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ trustTier, allowedOutputs: ['post_review'], metadata: { webhookOrigin: true, trustedOverlay: { 'REVIEW.md': 'Never use ghp_1234567890abcdef1234567890abcdef1234. See @/srv/notes.txt and @types/node.' } } }),
      })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      expect(prompt).toContain('--- REVIEW.md ---\nNever use ghp_***. See @ /srv/notes.txt and @types/node.')
      expect(ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' ? [f.event] : []).at(-1)).toMatchObject({ status: 'succeeded', ruleFiles: ['REVIEW.md'] })
    }
    finally {
      await handle.stop()
    }
  })

  it.each(['budget', 'incomplete', 'recovered', 'with comments', 'disabled comments', 'raw comments', 'prior comment', 'recovered with comments', 'prose', 'backticks', 'stream only', 'stream before empty'] as const)('retains diagnostics without publishing discarded reviews (%s)', async (scenario) => {
    const ws = new MockWebSocket('ws://localhost')
    const mixed = scenario === 'with comments' || scenario === 'recovered with comments'
    const recover = scenario === 'recovered with comments' || scenario === 'recovered' || scenario === 'prose' || scenario === 'backticks'
    const feedback = scenario === 'with comments' || scenario === 'disabled comments' || scenario === 'raw comments' || scenario === 'prior comment'
    const streamed = scenario === 'stream only' || scenario === 'stream before empty'
    const retry = scenario !== 'budget' && !feedback && !streamed
    let attempts = 0
    const priorWrites: boolean[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (context) => {
        attempts++
        const marker = join(context.sandbox.workspaceDir, 'discarded-turn.txt')
        priorWrites.push(existsSync(marker))
        if (attempts === 1) {
          await writeFile(marker, 'first response')
          const comment = { type: 'comment', target: 'pr', number: 7, body: 'Approval requires a product decision.' } as const
          if (streamed)
            context.onEvent({ type: 'agent.log', stream: 'text', summary: comment.body })
          if (scenario === 'stream before empty')
            context.onEvent({ type: 'agent.log', stream: 'text', summary: '{"proposals":[]}' })
          const raw = scenario === 'raw comments' || scenario === 'prior comment'
          const finalText = raw ? JSON.stringify({ proposals: [comment] }) : scenario === 'stream before empty' ? '{"proposals":[]}' : ''
          return ok({
            finalText: scenario === 'prior comment' ? `${finalText}\n{"proposals":[]}` : finalText,
            proposals: [
              { type: 'report_harness_issue', category: 'sandbox', summary: 'Missing tool in private-fixture-dir' },
              ...(!raw && feedback ? [comment] : []),
            ],
          })
        }
        if (!recover && !feedback)
          return ok({ finalText: '', proposals: [] })
        if (scenario === 'prose' || scenario === 'backticks') {
          const body = scenario === 'backticks' ? 'The sample uses ``` for Markdown.' : ''
          const review = { type: 'post_review', prNumber: 7, event: 'COMMENT', body, findings: [] }
          const preamble = scenario === 'prose' ? 'The schema uses {"count": 5} and "type": "post_review".' : ''
          const finalText = [preamble, '```pulld-proposals', JSON.stringify({ proposals: [review] }), '```'].join('\n')
          return ok({ finalText, proposals: [] })
        }
        return ok({
          finalText: '',
          proposals: [
            { type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] },
            { type: 'comment', target: 'pr', number: 7, body: 'Verified note' },
          ],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-diagnostics',
      profile: { ...DEFAULT_DAEMON_PROFILE, privateDetails: ['private-fixture-dir'] },
      drivers: [driver],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          allowedOutputs: mixed ? ['comment', 'post_review'] : ['post_review'],
          limits: { timeoutSec: 30, ...(scenario === 'budget' ? { maxTurns: 4 } : {}) },
        }),
      })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      const events = ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' ? [f.event] : [])
      const proposals = events.flatMap(e => e.type === 'job.proposal' ? [e.proposal] : [])
      expect(attempts).toBe(retry ? 2 : 1)
      if (streamed)
        expect(events.filter(e => e.type === 'agent.log' && e.summary === 'Approval requires a product decision.')).toHaveLength(1)
      expect(priorWrites).toEqual(retry ? [false, false] : [false])
      expect(proposals.map(p => p.type)).toEqual(['report_harness_issue', ...(recover ? ['post_review'] : []), ...(recover && mixed ? ['comment'] : [])])
      expect(JSON.stringify(proposals)).not.toContain('private-fixture-dir')
      expect(JSON.stringify(proposals)).not.toContain('Approval requires a product decision.')
      expect(events.find(e => e.type === 'job.completed')?.status).toBe(recover ? 'succeeded' : 'failed')
    }
    finally {
      await handle.stop()
    }
  })

  it.each(['conflicting', 'missing', 'valid', 'typed', 'verification', 'empty optional fields', 'unrelated list', 'escaped envelope'] as const)('checks the whole review before allowing writes (%s)', async (scenario) => {
    const ws = new MockWebSocket('ws://localhost')
    const review = { type: 'post_review', event: 'COMMENT', prNumber: 7, findings: [], body: '', comments: [] } as const
    const merge = { type: 'enable_auto_merge', prNumber: 7 } as const
    const clean = ['```pulld-proposals', JSON.stringify({ proposals: [review, merge] }), '```'].join('\n')
    const run = vi.fn<AgentDriver['run']>(async () => {
      if (scenario === 'unrelated list' || scenario === 'escaped envelope') {
        const body = scenario === 'unrelated list'
          ? 'The endpoint returns {"proposals":[{"title":"New plans"}]}.'
          : '{"\\u0070roposals":[{"type":"post_review","event":"REQUEST_CHANGES","prNumber":7,"findings":[]}]}'
        return ok({ finalText: JSON.stringify({ proposals: [{ ...review, body }, merge] }), proposals: [] })
      }
      if (scenario === 'empty optional fields') {
        const classification = {
          risk: { level: 'low', reason: 'Local change.' },
          architecture: { status: 'preserved', reason: 'No API changes.', invariantsChecked: [] },
          decisions: { needsHuman: false, question: '', hasUnverifiedAssumptions: null },
          breakGlass: null,
        }
        return ok({ finalText: JSON.stringify({ proposals: [{ ...review, classification }, merge] }), proposals: [] })
      }
      if (scenario === 'verification') {
        return ok({
          sessionId: 'fix-patch',
          finalText: '',
          proposals: [
            { ...review, comments: [], findings: [] },
            { type: 'propose_patch', title: 'Fix test', body: 'Fix', diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new' },
          ],
        })
      }
      if (scenario === 'missing')
        return ok({ finalText: '{"proposals":[]}', proposals: [] })
      if (scenario === 'conflicting')
        return ok({ finalText: `${clean.replace('COMMENT', 'REQUEST_CHANGES')}\n${clean}`, proposals: [] })
      if (scenario === 'typed')
        return ok({ finalText: '', proposals: [{ ...review, comments: [], findings: [] }, merge] })
      return ok({ finalText: clean, proposals: [] })
    })
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-write-review',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [{
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run,
        resume: async () => ok({ finalText: `${clean.replace('COMMENT', 'REQUEST_CHANGES')}\n${clean}`, proposals: [] }),
      }],
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      const job = makeJob({ allowedOutputs: ['post_review', 'enable_auto_merge', 'propose_patch'] })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })
      if (scenario === 'verification') {
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal'))
        ws.receiveFromRelay({ _tag: 'JobVerifyFeedback', jobId: job.id, round: 1, passed: false, outputTail: 'Failed test.' })
      }
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      const events = ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' ? [f.event] : [])
      const valid = scenario === 'valid' || scenario === 'typed' || scenario === 'empty optional fields' || scenario === 'unrelated list'
      expect(run).toHaveBeenCalledOnce()
      const expected = scenario === 'verification' ? ['post_review', 'propose_patch'] : valid ? ['post_review', 'enable_auto_merge'] : []
      expect(events.flatMap(e => e.type === 'job.proposal' ? [e.proposal.type] : [])).toEqual(expected)
      expect(events.find(e => e.type === 'job.completed')?.status).toBe(valid ? 'succeeded' : 'failed')
    }
    finally {
      await handle.stop()
    }
  })

  it('suppresses fallback PR comment when finalText contains malformed or empty pulld-proposals JSON', async () => {
    const sockets: MockWebSocket[] = []
    let turnIndex = 0
    const outputs = [
      '```pulld-proposals\n{"proposals":[{"type":"post_review","prNumber":7,broken\n```',
      '```pulld-proposals\n{"proposals":[]}\n```',
      '{"proposals":[{"type":"post_review","prNumber":7,broken',
      'Plain prose answer for human readers.',
    ]

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async () => {
        const text = outputs[turnIndex++] ?? ''
        return ok({ finalText: text, proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-suppress-raw',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const jobIds = ['job-malformed-fence', 'job-empty-fence', 'job-malformed-bare', 'job-plain-prose']
      for (const jobId of jobIds) {
        ws.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: jobId,
            trigger: 'issue_comment',
            allowedOutputs: ['comment', 'post_review'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() =>
          ws.sentFrames.some(
            f => f._tag === 'DaemonEvent' && f.jobId === jobId && f.event.type === 'job.completed',
          ),
        )
      }

      const proposalsFor = (jobId: string) => ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === jobId && f.event.type === 'job.proposal',
      )
      const logsFor = (jobId: string) => ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === jobId && f.event.type === 'agent.log',
        )
        .map(f => f.event.type === 'agent.log' ? f.event.summary : '')

      expect(proposalsFor('job-malformed-fence')).toHaveLength(0)
      expect(logsFor('job-malformed-fence').some(line => line.includes('Malformed pulld-proposals JSON; raw output suppressed from PR comments'))).toBe(true)

      expect(proposalsFor('job-empty-fence')).toHaveLength(0)
      expect(logsFor('job-empty-fence').some(line => line.includes('raw output suppressed from PR comments'))).toBe(true)

      expect(proposalsFor('job-malformed-bare')).toHaveLength(0)
      expect(logsFor('job-malformed-bare').some(line => line.includes('Malformed pulld-proposals JSON; raw output suppressed from PR comments'))).toBe(true)

      expect(proposalsFor('job-plain-prose')).toHaveLength(1)
      expect(proposalsFor('job-plain-prose')[0]?.event).toEqual({
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'comment',
          target: 'pr',
          number: 7,
          body: 'Plain prose answer for human readers.',
        },
      })
    }
    finally {
      await handle.stop()
    }
  })

  it('fails over on Capacity errors in backend=auto, cools down the limited driver, auto-pauses when all providers are exhausted, and respects explicit backends', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-failover-state-'))
    const socketPath = join(stateDir, 'control.sock')
    const sockets: MockWebSocket[] = []
    let currentTime = 1_000_000
    const claudeModels: Array<string | undefined> = []
    const httpModels: Array<string | undefined> = []
    let claudeWorkspaceDir: string | undefined
    let httpSawDirtyFile = false
    let claudeShouldFail = true
    let httpShouldFail = false

    const claudeRun = vi.fn(async (ctx: DriverRunContext) => {
      claudeModels.push(ctx.model)
      if (claudeShouldFail) {
        claudeWorkspaceDir = ctx.sandbox.workspaceDir
        await writeFile(join(ctx.sandbox.workspaceDir, 'partial-claude-edit.txt'), 'dirty', 'utf8')
        return err({
          _tag: 'Capacity' as const,
          message: 'Claude reached its usage limit. Retry after capacity returns.',
          limitConfirmed: true as const,
          retryAt: '2026-12-28T13:00:00.000Z',
          usage: { inputTokens: 10, outputTokens: 0, costUsd: 0 },
        })
      }
      return ok({
        finalText: 'Claude recovered',
        usage: { inputTokens: 40, outputTokens: 20, costUsd: 0.01 },
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 7,
            body: 'Review from claude',
          },
        ],
      })
    })

    const httpRun = vi.fn(async (ctx: DriverRunContext) => {
      httpModels.push(ctx.model)
      if (existsSync(join(ctx.sandbox.workspaceDir, 'partial-claude-edit.txt')) || ctx.sandbox.workspaceDir === claudeWorkspaceDir)
        httpSawDirtyFile = true
      if (httpShouldFail) {
        return err({
          _tag: 'Capacity' as const,
          message: 'Http reached its usage limit. Retry after capacity returns.',
        })
      }
      return ok({
        finalText: 'Http succeeded',
        usage: { inputTokens: 120, outputTokens: 60, costUsd: null },
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 7,
            body: 'Review from http',
          },
        ],
      })
    })

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-failover',
      now: () => currentTime,
      env: {},
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        driverOrder: ['claude', 'http'],
      },
      stateDir,
      controlSocketPath: socketPath,
      drivers: [
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: claudeRun,
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        },
        {
          id: 'http',
          probe: async () => ({ kind: 'http', id: 'http', ready: true }),
          run: httpRun,
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        },
      ],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      await handle.controlReady
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const eventsFor = (jobId: string) => ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === jobId,
        )
        .map(f => f.event)

      // 1. Auto job: claude hits Capacity on turn 1 -> fails over to http in the same job.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-failover-01',
          trigger: 'pr_review',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-failover-01').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(httpRun).toHaveBeenCalledTimes(1)
      expect(httpSawDirtyFile).toBe(false)
      expect(claudeModels).toEqual(['opus'])
      expect(httpModels).toEqual([undefined])

      const job1Events = eventsFor('job-failover-01')
      expect(job1Events).toContainEqual({
        type: 'agent.log',
        stream: 'system',
        summary: 'Provider claude reached its usage limit; failing over to http.',
      })
      expect(job1Events.filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-failover', backend: 'claude', model: 'opus', checksEarlier: true, asksEarlier: true },
        { type: 'job.claimed', daemonId: 'daemon-failover', backend: 'http', checksEarlier: true, asksEarlier: true },
      ])
      expect(job1Events).toContainEqual({
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'comment', target: 'pr', number: 7, body: 'Review from http' },
      })
      expect(job1Events.at(-1)).toEqual({
        type: 'job.completed',
        status: 'succeeded',
        usage: { inputTokens: 130, outputTokens: 60, costUsd: 0 },
        ruleFiles: [],
      })

      // 2. Subsequent auto job within the cooldown window routes directly to http without re-hitting claude.
      currentTime += 60_000
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-failover-02',
          trigger: 'pr_review',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-failover-02').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(httpRun).toHaveBeenCalledTimes(2)
      expect(eventsFor('job-failover-02').filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-failover', backend: 'http', checksEarlier: true, asksEarlier: true },
      ])

      expect(await requestControl({ path: socketPath, command: 'status', args: { reviewBudget: 1 } })).toMatchObject({
        value: {
          reviewBudget: {
            starts: 3,
            runs: 2,
            wouldDefer: 1,
            providers: {
              claude: { starts: 1, inputTokens: 10, outputTokens: 0 },
              http: { starts: 2, inputTokens: 240, outputTokens: 120 },
            },
          },
        },
      })

      // 3. Explicit backend='claude' does NOT switch providers even when claude hits Capacity.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-explicit-claude',
          backend: 'claude',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-explicit-claude').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(2)
      expect(httpRun).toHaveBeenCalledTimes(2)
      expect(eventsFor('job-explicit-claude').at(-1)).toEqual({
        type: 'job.completed',
        status: 'failed',
        failureReason: 'provider_capacity',
        limitConfirmed: true,
        retryAt: '2026-12-28T13:00:00.000Z',
        message: 'Claude reached its usage limit. Retry after capacity returns.',
        usage: { inputTokens: 10, outputTokens: 0, costUsd: 0 },
      })

      // 4. When all ready drivers enter cooldown, auto-pause all lanes and stop calling cooled drivers.
      currentTime += 60_000
      httpShouldFail = true
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-http-limited',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-http-limited').some(e => e.type === 'job.completed'))
      expect(httpRun).toHaveBeenCalledTimes(3)
      expect(eventsFor('job-http-limited').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'failed',
        failureReason: 'provider_capacity',
      })

      const laneFrames = ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonLanes' }> => f._tag === 'DaemonLanes',
      )
      expect(laneFrames.at(-1)).toEqual({
        _tag: 'DaemonLanes',
        pausedLanes: ['review', 'patch'],
        pauseReason: expect.stringMatching(/^All ready providers reached their usage limit\. The plan limit resets at \S+Z\.$/),
      })
      expect(existsSync(join(stateDir, 'paused-lanes.json'))).toBe(true)

      // Both claude (cooled earlier) and http (cooled later) are in cooldown: later jobs are deferred without pinging them.
      claudeShouldFail = false
      currentTime += 1000
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-all-cooled-paused',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-all-cooled-paused').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(2)
      expect(httpRun).toHaveBeenCalledTimes(3)
      expect(eventsFor('job-all-cooled-paused').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'cancelled',
        message: expect.stringMatching(/^\[pulld:deferred:plan_limit\] The plan limit resets at \d{4}-\d\d-\d\dT[\d:.]+Z\.$/),
      })

      // 5. Cooldown expiry does not auto-resume: lanes stay paused until explicit resume.
      currentTime += RATE_LIMIT_COOLDOWN_MS + 1
      httpShouldFail = false
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-after-cooldown-still-paused',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-after-cooldown-still-paused').some(e => e.type === 'job.completed'))
      expect(claudeRun).toHaveBeenCalledTimes(2)
      expect(eventsFor('job-after-cooldown-still-paused').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'cancelled',
      })

      const resumed = await requestControl({ path: socketPath, command: 'resume', args: { lane: 'all' } })
      expect(resumed?._tag).toBe('Ok')
      await waitFor(() => ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonLanes' }> => f._tag === 'DaemonLanes',
      ).at(-1)?.pausedLanes.length === 0)
      expect(existsSync(join(stateDir, 'paused-lanes.json'))).toBe(false)

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-after-resume',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-after-resume').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(3)
      expect(eventsFor('job-after-resume').filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-failover', backend: 'claude', model: 'opus', checksEarlier: true, asksEarlier: true },
      ])

      // 6. Explicit provider-specific job.model with backend='auto' neither fails over nor gets cooldown-rerouted.
      claudeShouldFail = true
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-explicit-model-no-failover',
          backend: 'auto',
          model: 'claude-opus-5-5',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-explicit-model-no-failover').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(4)
      expect(httpRun).toHaveBeenCalledTimes(3)
      expect(eventsFor('job-explicit-model-no-failover').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'failed',
        message: 'Claude reached its usage limit. Retry after capacity returns.',
      })

      // Even while claude is now in cooldown, another auto job with explicit model still selects claude.
      claudeShouldFail = false
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-explicit-model-ignores-cooldown',
          backend: 'auto',
          model: 'claude-opus-5-5',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-explicit-model-ignores-cooldown').some(e => e.type === 'job.completed'))

      expect(claudeRun).toHaveBeenCalledTimes(5)
      expect(httpRun).toHaveBeenCalledTimes(3)
      expect(eventsFor('job-explicit-model-ignores-cooldown').filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-failover', backend: 'claude', model: 'claude-opus-5-5', checksEarlier: true, asksEarlier: true },
      ])
    }
    finally {
      await handle.stop()
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('starts both lanes again after a plan limit, but never the lane that a person paused', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-lanes-resume-'))
    const controlSocketPath = join(stateDir, 'control.sock')
    let currentTime = Date.UTC(2026, 11, 24, 10, 0)
    const retryAt = new Date(currentTime + 60 * 60_000).toISOString()
    let isLimited = true
    const sockets: MockWebSocket[] = []
    const run = vi.fn(async () => isLimited
      ? err<TaskFailure>({ _tag: 'Capacity', message: 'Claude reached its usage limit.', limitConfirmed: true, retryAt })
      : ok({ finalText: 'Done', proposals: [{ type: 'comment' as const, target: 'pr' as const, number: 7, body: 'Done' }] }))
    const start = () => startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-lanes-resume',
      now: () => currentTime,
      pauseCheckMs: 5,
      env: {},
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['claude'] },
      stateDir,
      controlSocketPath,
      drivers: [{ id: 'claude', probe: async () => ({ kind: 'claude', id: 'claude', ready: true }), run, resume: async () => err({ _tag: 'Permanent', message: 'unused' }) }],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    const connect = async () => {
      const handle = start()
      await handle.controlReady
      const ws = sockets.at(-1)!
      ws.open()
      await waitFor(() => ws.sentFrames.some(frame => frame._tag === 'DaemonHello'))
      const lastPaused = () => ws.sentFrames.flatMap(frame => (frame._tag === 'DaemonHello' || frame._tag === 'DaemonLanes') && frame.pausedLanes ? [frame.pausedLanes] : []).at(-1)
      const doJob = async (id: string) => {
        ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id, trigger: 'pr_review', backend: 'auto', allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }) })
        const events = () => ws.sentFrames.flatMap(frame => frame._tag === 'DaemonEvent' && frame.jobId === id && frame.event.type === 'job.completed' ? [frame.event.status] : [])
        await waitFor(() => events().length > 0)
        return events()[0]
      }
      return { handle, lastPaused, doJob }
    }
    const status = async () => {
      const answer = await requestControl({ path: controlSocketPath, command: 'status', args: {} })
      return answer?._tag === 'Ok' ? (answer.value as { lanes: Record<string, unknown> }).lanes : undefined
    }

    let daemon = await connect()
    try {
      expect((await requestControl({ path: controlSocketPath, command: 'pause', args: { lane: 'patch' } }))?._tag).toBe('Ok')
      expect(await daemon.doJob('job-limited')).toBe('failed')
      expect(daemon.lastPaused()).toEqual(['review', 'patch'])
      expect(await status()).toMatchObject({ review: { paused: true, pause: { by: 'limit', hasReset: true } }, patch: { paused: true, pause: { by: 'person' } } })

      // The pause and its end survive a restart.
      await daemon.handle.stop('restart')
      daemon = await connect()
      expect(daemon.lastPaused()).toEqual(['review', 'patch'])

      isLimited = false
      currentTime += 60 * 60_000 + 5 * 60_000
      await waitFor(() => daemon.lastPaused()?.join() === 'patch')
      expect(await daemon.doJob('job-after-reset')).toBe('succeeded')
      expect(run).toHaveBeenCalledTimes(2)

      currentTime += 100 * 60 * 60_000
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(daemon.lastPaused()).toEqual(['patch'])
      expect(await status()).toMatchObject({ review: { paused: false }, patch: { paused: true, pause: { by: 'person' } } })
    }
    finally {
      await daemon.handle.stop('done')
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('persists auto-paused lanes across restarts until explicit resume', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-auto-pause-persist-'))
    const socketPath = join(stateDir, 'control.sock')
    let currentTime = 2_000_000
    let claudeShouldFail = true
    const sockets: MockWebSocket[] = []
    const claudeRun = vi.fn(async () => {
      if (claudeShouldFail) {
        return err({
          _tag: 'Capacity' as const,
          message: 'Claude reached its usage limit. Retry after capacity returns.',
        })
      }
      return ok({
        finalText: 'Resumed',
        proposals: [{
          type: 'comment' as const,
          target: 'pr' as const,
          number: 7,
          body: 'Resumed after explicit resume',
        }],
      })
    })

    const createDaemon = () => startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-auto-pause',
      now: () => currentTime,
      env: {},
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        driverOrder: ['claude'],
      },
      stateDir,
      controlSocketPath: socketPath,
      drivers: [{
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: claudeRun,
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      }],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    const eventsFor = (ws: MockWebSocket, jobId: string) => ws.sentFrames
      .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
        f._tag === 'DaemonEvent' && f.jobId === jobId,
      )
      .map(f => f.event)

    const handle1 = createDaemon()
    try {
      await handle1.controlReady
      const ws1 = sockets[0]!
      ws1.open()
      await waitFor(() => ws1.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws1.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-auto-pause-trigger', backend: 'auto', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => eventsFor(ws1, 'job-auto-pause-trigger').some(e => e.type === 'job.completed'))
      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(existsSync(join(stateDir, 'paused-lanes.json'))).toBe(true)
      const persisted = JSON.parse(await readFile(join(stateDir, 'paused-lanes.json'), 'utf8')) as Record<string, unknown>
      // An older version reads these two.
      expect(persisted).toMatchObject({
        paused: ['review', 'patch'],
        reason: 'All ready providers reached their usage limit.',
      })
    }
    finally {
      await handle1.stop('restart')
    }

    const handle2 = createDaemon()
    try {
      await handle2.controlReady
      const ws2 = sockets.at(-1)!
      ws2.open()
      await waitFor(() => ws2.sentFrames.some(f => f._tag === 'DaemonHello'))
      const hello = ws2.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello).toMatchObject({
        pausedLanes: ['review', 'patch'],
        pauseReason: 'All ready providers reached their usage limit.',
      })

      claudeShouldFail = false
      currentTime += RATE_LIMIT_COOLDOWN_MS + 1
      ws2.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-still-paused-after-restart', backend: 'auto', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => eventsFor(ws2, 'job-still-paused-after-restart').some(e => e.type === 'job.completed'))
      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(eventsFor(ws2, 'job-still-paused-after-restart').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'cancelled',
        message: '[pulld:deferred:plan_limit] The plan reached its limit.',
      })

      const resumed = await requestControl({ path: socketPath, command: 'resume', args: { lane: 'all' } })
      expect(resumed?._tag).toBe('Ok')
      expect(existsSync(join(stateDir, 'paused-lanes.json'))).toBe(false)

      ws2.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-after-explicit-resume', backend: 'auto', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => eventsFor(ws2, 'job-after-explicit-resume').some(e => e.type === 'job.completed'))
      expect(claudeRun).toHaveBeenCalledTimes(2)
      expect(eventsFor(ws2, 'job-after-explicit-resume').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'succeeded',
      })
    }
    finally {
      await handle2.stop('done')
    }

    const handle3 = createDaemon()
    try {
      const ws3 = sockets.at(-1)!
      ws3.open()
      await waitFor(() => ws3.sentFrames.some(f => f._tag === 'DaemonHello'))
      const hello = ws3.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello).toMatchObject({ pausedLanes: [] })
      expect(hello && hello._tag === 'DaemonHello' ? hello.pauseReason : undefined).toBeUndefined()
    }
    finally {
      await handle3.stop('done')
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('fails over on ContentPolicy refusals in backend=auto without cooling down the refused driver, and respects explicit backends', async () => {
    const sockets: MockWebSocket[] = []
    let codexRefuse = true
    let claudeRefuse = false
    let codexWorkspaceDir: string | undefined
    let claudeSawDirtyFile = false

    const codexRun = vi.fn(async (ctx: DriverRunContext) => {
      if (codexRefuse) {
        codexWorkspaceDir = ctx.sandbox.workspaceDir
        await writeFile(join(ctx.sandbox.workspaceDir, 'partial-codex-edit.txt'), 'dirty', 'utf8')
        return err({
          _tag: 'ContentPolicy' as const,
          message: 'Codex refused the request under its content policy.',
          usage: { inputTokens: 15, outputTokens: 0, costUsd: null },
        })
      }
      return ok({
        finalText: 'Codex succeeded',
        usage: { inputTokens: 50, outputTokens: 25, costUsd: null },
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 9,
            body: 'Review from codex',
          },
        ],
      })
    })

    const claudeRun = vi.fn(async (ctx: DriverRunContext) => {
      if (existsSync(join(ctx.sandbox.workspaceDir, 'partial-codex-edit.txt')) || ctx.sandbox.workspaceDir === codexWorkspaceDir)
        claudeSawDirtyFile = true
      if (claudeRefuse) {
        return err({
          _tag: 'ContentPolicy' as const,
          message: 'Claude refused the request under its content policy.',
        })
      }
      return ok({
        finalText: 'Claude succeeded after codex refusal',
        usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.02 },
        proposals: [
          {
            type: 'comment' as const,
            target: 'pr' as const,
            number: 9,
            body: 'Review from claude',
          },
        ],
      })
    })

    const opencodeRun = vi.fn(async () => ok({
      finalText: 'OpenCode succeeded after chained refusals',
      usage: { inputTokens: 80, outputTokens: 30, costUsd: null },
      proposals: [
        {
          type: 'comment' as const,
          target: 'pr' as const,
          number: 9,
          body: 'Review from opencode',
        },
      ],
    }))

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-policy-failover',
      env: {},
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        driverOrder: ['codex', 'claude', 'opencode'],
      },
      drivers: [
        {
          id: 'codex',
          probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
          run: codexRun,
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        },
        {
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: claudeRun,
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        },
        {
          id: 'opencode',
          probe: async () => ({ kind: 'opencode', id: 'opencode', ready: true }),
          run: opencodeRun,
          resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
        },
      ],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const eventsFor = (jobId: string) => ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === jobId,
        )
        .map(f => f.event)

      // 1. Auto job: codex refuses under ContentPolicy -> cleans workspace and fails over to claude.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-policy-01',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-policy-01').some(e => e.type === 'job.completed'))

      expect(codexRun).toHaveBeenCalledTimes(1)
      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(claudeSawDirtyFile).toBe(false)

      const job1Events = eventsFor('job-policy-01')
      expect(job1Events).toContainEqual({
        type: 'agent.log',
        stream: 'system',
        summary: 'Provider codex refused request (content policy); failing over to claude.',
      })
      expect(job1Events.filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-policy-failover', backend: 'codex', checksEarlier: true, asksEarlier: true },
        { type: 'job.claimed', daemonId: 'daemon-policy-failover', backend: 'claude', model: 'opus', checksEarlier: true, asksEarlier: true },
      ])
      expect(job1Events).toContainEqual({
        type: 'job.proposal',
        round: 1,
        proposal: { type: 'comment', target: 'pr', number: 9, body: 'Review from claude' },
      })
      expect(job1Events.at(-1)).toEqual({
        type: 'job.completed',
        status: 'succeeded',
        usage: { inputTokens: 115, outputTokens: 40, costUsd: 0.02 },
      })

      // 2. Next unrelated auto job still selects codex first (no global cooldown on ContentPolicy).
      codexRefuse = false
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-policy-02',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-policy-02').some(e => e.type === 'job.completed'))

      expect(codexRun).toHaveBeenCalledTimes(2)
      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(eventsFor('job-policy-02').filter(e => e.type === 'job.claimed')).toEqual([
        { type: 'job.claimed', daemonId: 'daemon-policy-failover', backend: 'codex', checksEarlier: true, asksEarlier: true },
      ])
      expect(eventsFor('job-policy-02').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'succeeded',
      })

      // 3. Explicit backend='codex' does NOT fail over on ContentPolicy.
      codexRefuse = true
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-policy-explicit',
          backend: 'codex',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-policy-explicit').some(e => e.type === 'job.completed'))

      expect(codexRun).toHaveBeenCalledTimes(3)
      expect(claudeRun).toHaveBeenCalledTimes(1)
      expect(eventsFor('job-policy-explicit').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'failed',
        message: 'Codex refused the request under its content policy.',
      })
      expect(eventsFor('job-policy-explicit').at(-1)).not.toHaveProperty('failureReason')

      // 4. Chained refusals: codex -> claude -> opencode succeeds.
      claudeRefuse = true
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-policy-chain',
          backend: 'auto',
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => eventsFor('job-policy-chain').some(e => e.type === 'job.completed'))

      expect(codexRun).toHaveBeenCalledTimes(4)
      expect(claudeRun).toHaveBeenCalledTimes(2)
      expect(opencodeRun).toHaveBeenCalledTimes(1)
      expect(eventsFor('job-policy-chain').at(-1)).toMatchObject({
        type: 'job.completed',
        status: 'succeeded',
      })
    }
    finally {
      await handle.stop()
    }
  })

  it('releases concurrency slot before emitting job.completed so immediate follow-up assignments succeed', async () => {
    const sockets: MockWebSocket[] = []
    let releaseJob1!: () => void
    let releaseJob2!: () => void
    let startedCount = 0

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        startedCount += 1
        if (ctx.job.id === 'job-slot-1') {
          await new Promise<void>((resolve) => {
            releaseJob1 = resolve
          })
        }
        else if (ctx.job.id === 'job-slot-2') {
          await new Promise<void>((resolve) => {
            releaseJob2 = resolve
          })
        }
        return ok({
          sessionId: `sess-${ctx.job.id}`,
          finalText: `Done ${ctx.job.id}`,
          proposals: [],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      concurrency: 2,
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-concurrency',
      profile,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      // Intercept ws.send so that the very instant job-slot-1 emits job.completed,
      // the relay synchronously assigns job-slot-3 (reproducing the live relay dispatch).
      let dispatchedJob3 = false
      const origSend = ws.send.bind(ws)
      ws.send = (data: string) => {
        origSend(data)
        const parsed = JSON.parse(data) as DaemonToRelayFrame
        if (
          !dispatchedJob3
          && parsed._tag === 'DaemonEvent'
          && parsed.jobId === 'job-slot-1'
          && parsed.event.type === 'job.completed'
        ) {
          dispatchedJob3 = true
          expect(handle.activeJobIds()).not.toContain('job-slot-1')
          ws.receiveFromRelay({
            _tag: 'JobAssign',
            job: makeJob({ id: 'job-slot-3', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
          })
        }
      }

      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-slot-1', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-slot-2', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => startedCount === 2)

      releaseJob1()

      const completedFor = (jobId: string) => ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === jobId && f.event.type === 'job.completed',
      )

      await waitFor(() => completedFor('job-slot-3') !== undefined)
      releaseJob2()
      await waitFor(() => completedFor('job-slot-2') !== undefined)

      for (const id of ['job-slot-1', 'job-slot-2', 'job-slot-3']) {
        const frame = completedFor(id)
        expect(frame?._tag).toBe('DaemonEvent')
        if (frame?._tag === 'DaemonEvent' && frame.event.type === 'job.completed')
          expect(frame.event.status).toBe('succeeded')
      }
    }
    finally {
      await handle.stop()
    }
  })

  it('hosts an ephemeral local tool broker for trusted jobs, forwards calls over WS, scrubs broker token, and withholds broker on untrusted jobs', async () => {
    const sockets: MockWebSocket[] = []
    let observedTrustedBrokerUrl: string | undefined
    let observedTrustedBrokerSocketPath: string | undefined
    let observedSocketMode = 0
    let observedUnixCallOutput = ''
    let observedTrustedBrokerToken = ''
    let observedToolOutput = ''
    let observedUnauthorizedStatus = 0
    let observedDisallowedStatus = 0
    let observedUntrustedBroker: unknown = 'unset'

    const callUnixSocket = (socketPath: string, path: string, token?: string, body?: string): Promise<{ status: number, body: string }> =>
      new Promise((resolvePromise, rejectPromise) => {
        const req = httpRequest({
          socketPath,
          path,
          method: body !== undefined ? 'POST' : 'GET',
          headers: {
            ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body, 'utf8')) } : {}),
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolvePromise({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', rejectPromise)
        if (body !== undefined)
          req.write(body)
        req.end()
      })

    const callBroker = async (
      broker: NonNullable<DriverRunContext['toolBroker']>,
      path: string,
      token?: string,
      body?: string,
    ): Promise<{ status: number, body: string }> => {
      if (broker.socketPath)
        return callUnixSocket(broker.socketPath, path, token, body)
      const res = await fetch(`${broker.url}${path}`, {
        method: body !== undefined ? 'POST' : 'GET',
        headers: {
          ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body } : {}),
      })
      return { status: res.status, body: await res.text() }
    }

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        if (ctx.job.trustTier === 'untrusted') {
          observedUntrustedBroker = ctx.toolBroker
          return ok({ finalText: 'untrusted ok', proposals: [] })
        }

        expect(ctx.toolBroker).toBeDefined()
        observedTrustedBrokerUrl = ctx.toolBroker!.url
        observedTrustedBrokerSocketPath = ctx.toolBroker!.socketPath
        observedTrustedBrokerToken = ctx.toolBroker!.token
        expect(ctx.systemPrompt).toContain('Brokered read-only tools: pr-list.')

        // Log the token intentionally to verify daemon scrubber strips it
        ctx.onEvent({
          type: 'agent.log',
          stream: 'tool',
          summary: `leaked ${ctx.toolBroker!.token}`,
        })

        const unauthRes = await callBroker(ctx.toolBroker!, '/tools')
        observedUnauthorizedStatus = unauthRes.status

        const listRes = await callBroker(ctx.toolBroker!, '/tools', ctx.toolBroker!.token)
        const listJson = JSON.parse(listRes.body) as { ok: boolean, tools: string[], descriptors: unknown[] }
        expect(listJson).toEqual({ ok: true, tools: ['pr-list'], descriptors: [] })

        const disallowedRes = await callBroker(
          ctx.toolBroker!,
          '/call',
          ctx.toolBroker!.token,
          JSON.stringify({ tool: 'ci-run-log', args: { runId: 1 } }),
        )
        observedDisallowedStatus = disallowedRes.status

        const callRes = await callBroker(
          ctx.toolBroker!,
          '/call',
          ctx.toolBroker!.token,
          JSON.stringify({ tool: 'pr-list', args: { state: 'open' } }),
        )
        const callJson = JSON.parse(callRes.body) as { ok: boolean, output?: string }
        expect(callJson.ok).toBe(true)
        observedToolOutput = callJson.output ?? ''

        if (process.platform !== 'win32' && ctx.toolBroker!.socketPath) {
          const sockStat = await stat(ctx.toolBroker!.socketPath)
          observedSocketMode = sockStat.mode & 0o777
          observedUnixCallOutput = callJson.output ?? ''
        }

        return ok({ finalText: 'trusted ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-tool-broker',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 2 },
      drivers: [driver],
      toolCallTimeoutMs: 5_000,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      const origSend = ws.send.bind(ws)
      ws.send = (data: string) => {
        origSend(data)
        const parsed = JSON.parse(data) as DaemonToRelayFrame
        if (parsed._tag === 'ToolRequest') {
          ws.receiveFromRelay({
            _tag: 'ToolResult',
            type: 'tool.result',
            jobId: parsed.jobId,
            callId: parsed.callId,
            ok: true,
            output: JSON.stringify([{ number: 77, title: 'Brokered PR' }]),
          })
        }
      }

      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-broker-trusted',
          trustTier: 'trusted',
          allowedTools: ['pr-list'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-broker-untrusted',
          trustTier: 'untrusted',
          allowedTools: [],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-broker-trusted' && f.event.type === 'job.completed')
        && ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-broker-untrusted' && f.event.type === 'job.completed'),
      )

      expect(observedUnauthorizedStatus).toBe(401)
      expect(observedDisallowedStatus).toBe(403)
      expect(observedToolOutput).toContain('Brokered PR')
      expect(observedUntrustedBroker).toBeUndefined()

      // Verify broker token was scrubbed from agent.log
      const leakedLog = ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-broker-trusted' && f.event.type === 'agent.log',
      )
      expect(leakedLog?._tag).toBe('DaemonEvent')
      if (leakedLog?._tag === 'DaemonEvent' && leakedLog.event.type === 'agent.log') {
        expect(leakedLog.event.summary).not.toContain(observedTrustedBrokerToken)
        expect(leakedLog.event.summary).toContain('[REDACTED_PRIVATE]')
      }

      // Broker server and Unix socket are closed and cleaned up after job finishes
      if (process.platform !== 'win32') {
        expect(observedTrustedBrokerUrl).toBeUndefined()
        expect(observedTrustedBrokerSocketPath).toBeDefined()
        expect(observedSocketMode).toBe(0o600)
        expect(observedUnixCallOutput).toContain('Brokered PR')
        expect(existsSync(observedTrustedBrokerSocketPath!)).toBe(false)
      }
      else if (observedTrustedBrokerUrl) {
        await expect(fetch(`${observedTrustedBrokerUrl}/tools`)).rejects.toThrow()
      }
    }
    finally {
      await handle.stop()
    }
  })

  it('serves toolDescriptors from GET /tools and renders flag signatures and maxToolCalls into systemPrompt', async () => {
    const sockets: MockWebSocket[] = []
    let observedListJson: unknown
    let observedSystemPrompt = ''

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        observedSystemPrompt = ctx.systemPrompt
        if (ctx.toolBroker!.socketPath) {
          observedListJson = await new Promise<unknown>((resolvePromise, rejectPromise) => {
            const req = httpRequest({
              socketPath: ctx.toolBroker!.socketPath,
              path: '/tools',
              method: 'GET',
              headers: { authorization: `Bearer ${ctx.toolBroker!.token}` },
            }, (res) => {
              const chunks: Buffer[] = []
              res.on('data', (chunk: Buffer) => chunks.push(chunk))
              res.on('end', () => resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
            })
            req.on('error', rejectPromise)
            req.end()
          })
        }
        else {
          const listRes = await fetch(`${ctx.toolBroker!.url}/tools`, {
            headers: { authorization: `Bearer ${ctx.toolBroker!.token}` },
          })
          observedListJson = await listRes.json()
        }
        return ok({ finalText: 'done', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-tool-descriptors',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 1 },
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const descriptor = {
        name: 'sentry-issue',
        description: 'Fetch one Sentry issue.',
        args: {
          issueId: { type: 'string' as const, required: true, description: 'Sentry issue ID.' },
        },
      }
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-tool-desc-01',
          trustTier: 'trusted',
          allowedTools: ['sentry-issue'],
          toolDescriptors: [descriptor],
          limits: { timeoutSec: 30, maxVerifyRounds: 0, maxToolCalls: 15 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-tool-desc-01' && f.event.type === 'job.completed'),
      )

      expect(observedListJson).toEqual({
        ok: true,
        tools: ['sentry-issue'],
        descriptors: [descriptor],
      })
      expect(observedSystemPrompt).toContain('- `sentry-issue --issue-id <string>`: Fetch one Sentry issue.')
      expect(observedSystemPrompt).toContain('Tool call budget: up to 15 calls for this job.')
    }
    finally {
      await handle.stop()
    }
  })

  it('injects projected operator globalRules and skills into systemPrompt for trusted jobs only', async () => {
    const sockets: MockWebSocket[] = []
    const observedPrompts = new Map<string, string>()
    const hostAssets = await mkdtemp(join(tmpdir(), 'pulld-daemon-skills-'))
    const ruleFile = join(hostAssets, 'WRITING.md')
    const skillDir = join(hostAssets, 'pull-request-summary')
    await mkdir(skillDir, { recursive: true })
    await writeFile(ruleFile, 'Use plain words and short sentences.\n', 'utf8')
    await writeFile(join(skillDir, 'SKILL.md'), [
      '---',
      'name: pull-request-summary',
      'description: Drafts concise PR descriptions against the repo template.',
      '---',
      '',
      '# Pull request summary',
    ].join('\n'), 'utf8')

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        observedPrompts.set(ctx.job.id, ctx.systemPrompt)
        return ok({ finalText: 'done', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-operator-skills',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        concurrency: 1,
        globalRules: [ruleFile],
        skills: [skillDir],
      },
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-skills-trusted', trustTier: 'trusted', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-skills-trusted' && f.event.type === 'job.completed'),
      )

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-skills-untrusted', trustTier: 'untrusted', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-skills-untrusted' && f.event.type === 'job.completed'),
      )

      const trustedPrompt = observedPrompts.get('job-skills-trusted') ?? ''
      expect(trustedPrompt).toContain('## Operator Rules')
      expect(trustedPrompt).toContain('Use plain words and short sentences.')
      expect(trustedPrompt).toContain('## Operator Skills')
      expect(trustedPrompt).toContain('pull-request-summary')
      expect(trustedPrompt).toContain('SKILL.md')

      const untrustedPrompt = observedPrompts.get('job-skills-untrusted') ?? ''
      expect(untrustedPrompt).not.toContain('## Operator Rules')
      expect(untrustedPrompt).not.toContain('## Operator Skills')
      expect(untrustedPrompt).not.toContain('Use plain words and short sentences.')
    }
    finally {
      await handle.stop()
      await rm(hostAssets, { recursive: true, force: true })
    }
  })

  it.each<[string, SafeOutputType[], boolean, boolean]>([
    ['only writes a review', ['post_review', 'enable_auto_merge'], false, false],
    ['can also write the description', ['post_review', 'update_pr'], false, true],
    ['has skills of its own lane', ['post_review'], true, true],
  ])('names the skills of the operator in a review that %s', async (_name, allowedOutputs, ownSkills, isNamed) => {
    const hostAssets = await mkdtemp(join(tmpdir(), 'pulld-review-skills-'))
    const ruleFile = join(hostAssets, 'WRITING.md')
    const skillDir = join(hostAssets, 'pull-request-summary')
    await mkdir(skillDir)
    await writeFile(ruleFile, 'Use plain words.\n')
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: pull-request-summary\ndescription: Drafts a description.\n---\n')
    let systemPrompt = ''
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        systemPrompt = ctx.systemPrompt
        return err({ _tag: 'Permanent', message: 'done' })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const sockets: MockWebSocket[] = []
    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-review-skills',
      profile: { ...DEFAULT_DAEMON_PROFILE, globalRules: [ruleFile], ...(ownSkills ? { lanes: { review: { skills: [skillDir] } } } : { skills: [skillDir] }) },
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-review-skills', allowedOutputs }) })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      expect(systemPrompt).toContain('Use plain words.')
      expect(systemPrompt.includes('## Operator Skills')).toBe(isNamed)
    }
    finally {
      await handle.stop()
      await rm(hostAssets, { recursive: true, force: true })
    }
  })

  it('forwards report_harness_issue proposals even when not explicitly listed in job.allowedOutputs', async () => {
    const sockets: MockWebSocket[] = []
    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: async () => ok({
        finalText: 'done',
        proposals: [
          {
            type: 'report_harness_issue',
            category: 'sandbox',
            summary: 'Read-only runtime dir blocked lock file.',
            details: 'XDG_RUNTIME_DIR pointed to /run/user/1001.',
          },
          {
            type: 'propose_patch',
            title: 'Should be dropped',
            body: 'Not in allowedOutputs',
            diff: 'diff --git a/a b/a\n',
          },
        ],
      }),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-harness-issue',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 1 },
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-harness-01',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['upsert_issue', 'comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-harness-01' && f.event.type === 'job.completed'),
      )

      const emittedProposals = ws.sentFrames.filter(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-harness-01' && f.event.type === 'job.proposal',
      )
      expect(emittedProposals).toHaveLength(1)
      expect(emittedProposals[0]?.event).toEqual({
        type: 'job.proposal',
        round: 1,
        proposal: {
          type: 'report_harness_issue',
          category: 'sandbox',
          summary: 'Read-only runtime dir blocked lock file.',
          details: 'XDG_RUNTIME_DIR pointed to /run/user/1001.',
        },
      })
    }
    finally {
      await handle.stop()
    }
  })

  it('keeps active jobs running across a brief relay WebSocket disconnect and flushes buffered events on reconnect', async () => {
    const sockets: MockWebSocket[] = []
    let releaseRun: (() => void) | undefined
    let startedResolve: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve
    })

    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: async (ctx) => {
        ctx.onEvent({ type: 'agent.log', stream: 'text', summary: 'before disconnect' })
        startedResolve?.()
        await new Promise<void>((resolve) => {
          releaseRun = resolve
        })
        ctx.onEvent({ type: 'agent.log', stream: 'text', summary: 'during disconnect' })
        return ok({
          finalText: 'done',
          proposals: [{ type: 'comment', target: 'pr', number: 1, body: 'survived reconnect' }],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-reconnect-grace',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 1 },
      drivers: [driver],
      reconnectGraceMs: 5_000,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws1 = sockets[0]!
      ws1.open()
      await waitFor(() => ws1.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws1.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-reconnect-01',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await started
      // Simulate a brief relay WebSocket drop while the job is running.
      ws1.close()
      expect(handle.activeJobIds()).toEqual(['job-reconnect-01'])

      // Driver finishes while disconnected; frames should buffer.
      if (releaseRun)
        releaseRun()
      await waitFor(() => sockets.length >= 2, 3_000)

      const ws2 = sockets[1]!
      ws2.open()
      await waitFor(() =>
        ws2.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-reconnect-01' && f.event.type === 'job.completed'),
      )

      const hello2 = ws2.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello2?._tag === 'DaemonHello' ? hello2.activeJobIds : undefined).toEqual(['job-reconnect-01'])
      expect(ws2.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-reconnect-01' && f.event.type === 'job.proposal',
      )).toBe(true)
      expect(ws2.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-reconnect-01' && f.event.type === 'job.completed' && f.event.status === 'succeeded',
      )).toBe(true)
    }
    finally {
      await handle.stop()
    }
  })

  it.each([
    ['a review', { trigger: 'pr_review', allowedOutputs: ['comment', 'post_review'] }, 'untrusted'],
    ['a review that may propose a patch', { trigger: 'pr_review', allowedOutputs: ['post_review', 'propose_patch'] }, 'untrusted'],
    ['a manual review of a pull request', { trigger: 'manual', allowedOutputs: ['comment', 'post_review'] }, 'untrusted'],
    ['a manual review that names no pull request', { trigger: 'manual', allowedOutputs: ['comment', 'post_review'], repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40) } }, 'untrusted'],
    ['an answer to a comment', { trigger: 'issue_comment', allowedOutputs: ['comment'] }, 'untrusted'],
    ['a repair', { trigger: 'repair', allowedOutputs: ['comment', 'propose_patch'] }, 'trusted'],
    ['a fix that a comment asks for', { trigger: 'issue_comment', allowedOutputs: ['comment', 'propose_patch'] }, 'trusted'],
    ['a scheduled run', { trigger: 'schedule', allowedOutputs: ['upsert_issue'] }, 'trusted'],
  ] as const)('gives write tools to work that writes, never to a review: %s', async (_name, job, tools) => {
    const ws = new MockWebSocket('ws://localhost')
    const rules = await mkdtemp(join(tmpdir(), 'pulld-review-tools-'))
    await writeFile(join(rules, 'WRITING.md'), 'Use plain words.\n')
    const seen: DriverRunContext[] = []
    const run: AgentDriver['run'] = async (ctx) => {
      seen.push(ctx)
      return ok({ finalText: 'done', proposals: [{ type: 'comment', target: 'pr', number: 7, body: 'done' }] })
    }
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-review-tools',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        driverOrder: ['codex', 'claude'],
        globalRules: [join(rules, 'WRITING.md')],
        mcps: { docs: { url: 'https://mcp.example.com' } },
        repoMcps: { 'acme/*': ['docs'] },
      },
      drivers: (['codex', 'claude'] as const).map(id => ({
        id,
        probe: async () => ({ kind: id, id, ready: true, ...(id === 'codex' ? { trustTiers: ['trusted'] as Array<'trusted' | 'untrusted'> } : {}) }),
        run: ctx => run({ ...ctx, model: id }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      })),
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ ...job, allowedOutputs: [...job.allowedOutputs], backend: 'auto', trustTier: 'trusted', allowedTools: ['pr-list'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      const isTrusted = tools === 'trusted'
      expect(seen.map(ctx => ({
        trustTier: ctx.trustTier,
        program: ctx.model,
        hasTools: ctx.toolBroker !== undefined,
        promptNamesTools: ctx.systemPrompt.includes('pulld tool'),
        servers: Object.keys(ctx.sandbox.mcps),
        hasRules: ctx.systemPrompt.includes('Use plain words.'),
      }))).toEqual([{
        trustTier: tools,
        program: isTrusted ? 'codex' : 'claude',
        hasTools: isTrusted,
        promptNamesTools: isTrusted,
        servers: isTrusted ? ['docs'] : [],
        hasRules: true,
      }])
    }
    finally {
      await handle.stop()
      await rm(rules, { recursive: true, force: true })
    }
  })

  it.each([
    ['codex', undefined, 'Set "agent: auto" in the workflow and in .pulld.yaml.'],
    ['codex', 'gpt-5.5', 'Remove the model "gpt-5.5" and set "agent: auto" in the workflow and in .pulld.yaml.'],
    ['auto', 'gpt-5.5', 'Remove the model "gpt-5.5" in the workflow and in .pulld.yaml.'],
  ] as const)('says what to change when a repository asks for Codex (%s, %s)', (backend, model, step) => {
    const job = makeJob({ backend, ...(model ? { model } : {}), allowedOutputs: ['post_review'] })
    const refusals = createRefusals(job, 'untrusted')
    for (const sentence of [refusals.codex(), refusals.program('codex', false), refusals.model('codex')])
      expect(sentence).toContain(step)
  })

  it('shows only a whole sentence of its own in a public comment', () => {
    const job = makeJob({ backend: 'codex', model: 'gpt-5.5', allowedOutputs: ['post_review'] })
    const refusals = createRefusals(job, 'untrusted')
    const ours = [refusals.codex(), refusals.program('codex', true), refusals.model('codex'), refusals.all(), refusals.mac(true), refusals.mac(false), refuseOpenCode(undefined)!, refuseOpenCode('house-model')!]
    for (const sentence of ours)
      expect(readRefusal(sentence, job)).toBe(sentence)
    for (const text of [
      `${refusals.all()} See [this](https://example.com) ![x](https://example.com/x.png)`,
      'This daemon cannot review this. See https://example.com',
      'This Mac cannot run this ![x](https://example.com/x.png)',
      refuseOpenCode('www.example.com')!,
      refuseOpenCode('x](https:example.com)')!,
      refusals.codex().replace('gpt-5.5', 'other'),
      '',
    ])
      expect(readRefusal(text, job), text).toBeUndefined()
  })

  it.each<Array<{ id: 'codex' | 'claude', trustTiers?: Array<'trusted' | 'untrusted'> }> extends infer E ? [E, number | undefined] : never>([
    [[{ id: 'codex', trustTiers: ['trusted'] }], -1],
    [[{ id: 'codex', trustTiers: ['trusted', 'untrusted'] }], undefined],
    [[{ id: 'codex', trustTiers: ['trusted'] }, { id: 'claude' }], undefined],
  ])('lets another daemon take the reviews when only trusted-only drivers are ready (%#)', async (entries, priority) => {
    const ws = new MockWebSocket('ws://localhost')
    const lines: string[] = []
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-pool',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: entries.map(({ id, trustTiers }) => ({
        id,
        probe: async () => ({ kind: id, id, ready: true, ...(trustTiers ? { trustTiers } : {}) }),
        run: async () => err({ _tag: 'Permanent', message: 'unused' }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      })),
      createWebSocket: () => ws as unknown as WebSocket,
      onLog: line => lines.push(line),
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      expect(ws.sentFrames.find(f => f._tag === 'DaemonHello')).toMatchObject(priority === undefined ? { drivers: entries.map(() => ({})) } : { priority })
      expect(ws.sentFrames.some(f => f._tag === 'DaemonHello' && f.priority !== undefined)).toBe(priority !== undefined)
      expect(lines.some(line => line.includes('Reviews need Claude Code'))).toBe(priority !== undefined)
    }
    finally {
      await handle.stop()
    }
  })

  it.each([
    ['codex', undefined, undefined, ['trusted'] as Array<'trusted' | 'untrusted'>, 'gpt-6.2-sol', 'could not run without a shell'],
    ['codex', '1', 'docker' as const, undefined, 'gpt-6.2-sol', 'could not run without a shell'],
    ['agy', '1', undefined, undefined, 'gemini-2.5-pro', 'PULLD_OUTER_SANDBOX'],
  ] as const)('routes untrusted auto jobs away from %s (outer=%s, sandbox=%s) and fails fast when a job names it', async (blocked, outerSandbox, sandboxBackend, probedTiers, pinnedModel, reason) => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-routes-'))
    const socket = join(dir, 'control.sock')
    const sockets: MockWebSocket[] = []
    const ranDrivers: Array<{ jobId: string, driver: string }> = []

    const makeMockDriver = (id: 'codex' | 'agy' | 'claude'): AgentDriver => ({
      id,
      probe: async () => ({ kind: id, id, ready: true, ...(id === blocked && probedTiers ? { trustTiers: probedTiers } : {}) }),
      run: async (ctx) => {
        ranDrivers.push({ jobId: ctx.job.id, driver: id })
        return ok({
          finalText: `done by ${id}`,
          proposals: [{ type: 'comment', target: 'pr', number: 1010, body: `reviewed by ${id}` }],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    })

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-outer-sandbox',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: [blocked, 'claude'], concurrency: 4 },
      drivers: [makeMockDriver(blocked), makeMockDriver('claude')],
      ...(sandboxBackend ? { sandboxBackend, dockerImage: 'pulld-test:latest', stateDir: dir } : {}),
      controlSocketPath: socket,
      env: { ...process.env, PULLD_OUTER_SANDBOX: outerSandbox },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // 1. Trusted auto job still uses it (first in driverOrder).
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-outer-trusted',
          backend: 'auto',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      // 2. Untrusted auto job skips it and routes to claude.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-outer-untrusted-auto',
          backend: 'auto',
          trustTier: 'untrusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      // 3. An untrusted job that names it fails fast without invoking it.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-outer-untrusted-codex',
          backend: blocked,
          trustTier: 'untrusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      // 4. Auto job with a pinned model for the blocked provider on untrusted tier fails fast instead of sending it to claude.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-outer-untrusted-pinned',
          backend: 'auto',
          model: pinnedModel,
          trustTier: 'untrusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ['job-outer-trusted', 'job-outer-untrusted-auto', 'job-outer-untrusted-codex', 'job-outer-untrusted-pinned'].every(id =>
          ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === id && f.event.type === 'job.completed'),
        ),
      )

      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      const helloDrivers = hello?._tag === 'DaemonHello' ? hello.drivers : []
      expect(helloDrivers.find(d => d.kind === blocked)?.trustTiers).toEqual(['trusted'])
      expect(helloDrivers.find(d => d.kind === 'claude')?.trustTiers).toBeUndefined()

      await handle.controlReady
      let status = ''
      expect(await runCli(['status', '--socket', socket], { env: { HOME: dir }, stdout: text => status += text })).toBe(0)
      expect(status).toContain(`Providers: ${blocked} (ready, not for reviews), claude (ready)`)

      expect(ranDrivers).toContainEqual({ jobId: 'job-outer-trusted', driver: blocked })
      expect(ranDrivers).toContainEqual({ jobId: 'job-outer-untrusted-auto', driver: 'claude' })
      expect(ranDrivers.some(entry => entry.jobId === 'job-outer-untrusted-codex')).toBe(false)
      expect(ranDrivers.some(entry => entry.jobId === 'job-outer-untrusted-pinned')).toBe(false)

      const explicitFail = ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-outer-untrusted-codex' && f.event.type === 'job.completed',
      )
      expect(explicitFail?._tag === 'DaemonEvent' && explicitFail.event.type === 'job.completed' ? explicitFail.event.status : undefined).toBe('failed')
      expect(explicitFail?._tag === 'DaemonEvent' && explicitFail.event.type === 'job.completed' ? explicitFail.event.message : '').toContain(reason)

      const pinnedFail = ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-outer-untrusted-pinned' && f.event.type === 'job.completed',
      )
      expect(pinnedFail?._tag === 'DaemonEvent' && pinnedFail.event.type === 'job.completed' ? pinnedFail.event.status : undefined).toBe('failed')
      expect(pinnedFail?._tag === 'DaemonEvent' && pinnedFail.event.type === 'job.completed' ? pinnedFail.event.message : '').toContain(pinnedModel)
    }
    finally {
      await handle.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('routes PR reviews to codex first under PULLD_OUTER_SANDBOX=1 when codex probes with untrusted trustTier', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-codex-first-'))
    const socket = join(dir, 'control.sock')
    const sockets: MockWebSocket[] = []
    const ran: Array<{ jobId: string, driver: string, trustTier: string }> = []

    const makeMock = (id: 'codex' | 'claude'): AgentDriver => ({
      id,
      probe: async () => ({
        kind: id,
        id,
        ready: true,
        ...(id === 'codex' ? { trustTiers: ['trusted', 'untrusted'] as Array<'trusted' | 'untrusted'> } : {}),
      }),
      run: async (ctx) => {
        ran.push({ jobId: ctx.job.id, driver: id, trustTier: ctx.trustTier })
        return ok({
          finalText: '',
          proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] }],
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    })

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-codex-first',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['codex', 'claude'], concurrency: 3 },
      drivers: [makeMock('codex'), makeMock('claude')],
      controlSocketPath: socket,
      stateDir: dir,
      env: { ...process.env, PULLD_OUTER_SANDBOX: '1' },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      expect(hello?._tag === 'DaemonHello' ? hello.drivers.find(d => d.kind === 'codex')?.trustTiers : undefined).toEqual(['trusted', 'untrusted'])
      expect(hello?._tag === 'DaemonHello' ? hello.priority : 'bad').toBeUndefined()

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-codex-pr-review', backend: 'auto', trustTier: 'untrusted', allowedOutputs: ['post_review'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-codex-pr-review' && f.event.type === 'job.completed'))
      expect(ran).toEqual([{ jobId: 'job-codex-pr-review', driver: 'codex', trustTier: 'untrusted' }])

      await handle.controlReady
      let status = ''
      expect(await runCli(['status', '--socket', socket], { env: { HOME: dir }, stdout: text => status += text })).toBe(0)
      expect(status).toContain('Providers: codex (ready), claude (ready)')
    }
    finally {
      await handle.stop()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('tells the relay which jobs a Mac can run, and says why it refuses the others', async () => {
    const sockets: MockWebSocket[] = []
    const kinds = ['claude', 'codex', 'opencode', 'agy', 'http'] as const
    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-mac',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 1 },
      sandboxBackend: 'seatbelt',
      drivers: kinds.map((id): AgentDriver => ({
        id,
        probe: async () => ({ kind: id, id, ready: true }),
        run: async () => ok({ finalText: 'should not run', proposals: [] }),
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      })),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })
    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      const tiers = hello?._tag === 'DaemonHello' ? Object.fromEntries(hello.drivers.map(driver => [driver.kind, driver.trustTiers])) : {}
      expect(tiers).toEqual({ claude: [], opencode: ['untrusted'], http: ['trusted', 'untrusted'], codex: [], agy: [] })

      const refused = [
        { id: 'claude-trusted', backend: 'claude', trustTier: 'trusted' },
        { id: 'claude-untrusted', backend: 'claude', trustTier: 'untrusted', reason: 'this service cannot use a Claude login in the macOS sandbox.' },
        { id: 'codex-untrusted', backend: 'codex', trustTier: 'untrusted' },
        { id: 'pinned-model', backend: 'auto', model: 'gpt-6.2-sol', trustTier: 'untrusted' },
        { id: 'pinned-claude', backend: 'auto', model: 'claude-opus-5-5', trustTier: 'trusted' },
      ] as const
      for (const job of refused) {
        ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: job.id, backend: job.backend, trustTier: job.trustTier, ...('model' in job ? { model: job.model } : {}), allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }) })
        const finished = () => ws.sentFrames.find(f => f._tag === 'DaemonEvent' && f.jobId === job.id && f.event.type === 'job.completed')
        await waitFor(() => finished() !== undefined)
        expect(finished(), job.id).toMatchObject({ event: { status: 'failed', message: `This Mac cannot run this ${job.trustTier} job, because ${'reason' in job ? job.reason : 'macOS lets an agent with a shell read secrets from your other programs.'} ${job.trustTier === 'untrusted' ? 'Use OpenCode with an API key, or a local model.' : 'Use a local model.'}` } })
      }
    }
    finally {
      await handle.stop()
    }
  })

  it.each([
    ['opencode', 'trusted', undefined, undefined, 'claude'],
    ['opencode', 'untrusted', undefined, undefined, 'claude'],
    ['opencode', 'untrusted', 'openai/gpt-5.5', undefined, 'opencode'],
    ['codex', 'untrusted', undefined, ['trusted'] as Array<'trusted' | 'untrusted'>, 'claude'],
    ['codex', 'untrusted', undefined, ['trusted', 'untrusted'] as Array<'trusted' | 'untrusted'>, 'codex'],
  ] as const)('reports the limit of Claude, or moves to the next program that can run the job (%s, %s, %s, %j)', async (next, trustTier, model, codexTiers, last) => {
    const ws = new MockWebSocket('ws://localhost')
    const runs: string[] = []
    const retryAt = new Date(Date.now() + 60 * 60_000).toISOString()
    const makeDriver = (id: 'claude' | 'opencode' | 'codex'): AgentDriver => ({
      id,
      probe: async () => ({ kind: id, id, ready: true, ...(id === 'codex' && codexTiers ? { trustTiers: codexTiers } : {}) }),
      run: async (ctx) => {
        runs.push(`${ctx.job.id}:${id}`)
        return id === 'claude'
          ? err({ _tag: 'Capacity', message: 'Claude reached its usage limit.', limitConfirmed: true, retryAt })
          : ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] }] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    })
    const { PULLD_OPENCODE_MODEL: _own, ...env } = process.env
    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-limit',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['claude', next] },
      drivers: [makeDriver('claude'), makeDriver(next)],
      env: { ...env, ...(model ? { PULLD_OPENCODE_MODEL: model } : {}) },
      bwrapAvailable: true,
      createWebSocket: () => ws as unknown as WebSocket,
    })
    try {
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      // The second job starts while Claude is still at its limit.
      for (const id of ['job-limit-1', 'job-limit-2']) {
        ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id, backend: 'auto', trustTier, allowedOutputs: ['post_review'] }) })
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === id && f.event.type === 'job.completed'))
        expect(ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' && f.jobId === id ? [f.event] : []).at(-1)).toMatchObject(last !== 'claude'
          ? { type: 'job.completed', status: 'succeeded' }
          : { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity', limitConfirmed: true, retryAt, message: expect.stringContaining('reached its usage limit') })
      }
      expect(runs).toEqual(last !== 'claude'
        ? ['job-limit-1:claude', `job-limit-1:${last}`, `job-limit-2:${last}`]
        : ['job-limit-1:claude'])
    }
    finally {
      await handle.stop()
    }
  })

  it('enforces trustTiers declared by custom drivers across auto, pinned, and explicit selection', async () => {
    const sockets: MockWebSocket[] = []
    const ranDrivers: Array<{ jobId: string, driver: string }> = []

    const customClaude: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, trustTiers: ['trusted'] }),
      run: async (ctx) => {
        ranDrivers.push({ jobId: ctx.job.id, driver: 'claude' })
        return ok({ finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const customAgy: AgentDriver = {
      id: 'agy',
      probe: async () => ({ kind: 'agy', id: 'agy', ready: true }),
      run: async (ctx) => {
        ranDrivers.push({ jobId: ctx.job.id, driver: 'agy' })
        return ok({ finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-custom-tiers',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['claude', 'agy'], concurrency: 4 },
      drivers: [customAgy, customClaude],
      env: { ...process.env, PULLD_OUTER_SANDBOX: '0' },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      const advertisedKinds = hello?._tag === 'DaemonHello' ? hello.drivers.map(d => d.kind) : []
      expect(advertisedKinds).toEqual(['claude', 'agy'])

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-custom-auto', backend: 'auto', trustTier: 'untrusted', allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-custom-explicit', backend: 'claude', trustTier: 'untrusted', allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() =>
        ['job-custom-auto', 'job-custom-explicit'].every(id =>
          ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === id && f.event.type === 'job.completed'),
        ),
      )

      expect(ranDrivers).toContainEqual({ jobId: 'job-custom-auto', driver: 'agy' })
      expect(ranDrivers.some(entry => entry.jobId === 'job-custom-explicit')).toBe(false)
      const explicitFail = ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-custom-explicit' && f.event.type === 'job.completed',
      )
      expect(explicitFail?._tag === 'DaemonEvent' && explicitFail.event.type === 'job.completed' ? explicitFail.event.status : undefined).toBe('failed')
    }
    finally {
      await handle.stop()
    }

    // Untrusted-only codex driver inside --sandbox docker has empty trust-tier overlap and must be marked unavailable (never promoted to trusted).
    const emptyOverlapDir = await mkdtemp(join(tmpdir(), 'pulld-overlap-'))
    const emptyOverlapSockets: MockWebSocket[] = []
    const untrustedOnlyCodex: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true, trustTiers: ['untrusted'] }),
      run: async () => ok({ finalText: 'should not run', proposals: [] }),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const overlapHandle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-empty-overlap',
      profile: { ...DEFAULT_DAEMON_PROFILE, driverOrder: ['codex'], concurrency: 1 },
      drivers: [untrustedOnlyCodex],
      sandboxBackend: 'docker',
      dockerImage: 'pulld-test:latest',
      stateDir: emptyOverlapDir,
      env: { ...process.env, PULLD_OUTER_SANDBOX: '0' },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        emptyOverlapSockets.push(ws)
        return ws as unknown as WebSocket
      },
      fetch: async () => new Response('not needed', { status: 404 }),
    })
    try {
      const ws = emptyOverlapSockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      const hello = ws.sentFrames.find(f => f._tag === 'DaemonHello')
      const codexStatus = hello?._tag === 'DaemonHello' ? hello.drivers.find(d => d.kind === 'codex') : undefined
      expect(codexStatus?.ready).toBe(true)
      expect(codexStatus?.trustTiers).toEqual([])
      // Must reject both trusted and untrusted jobs rather than promoting to trusted.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({ id: 'job-overlap-trusted', backend: 'codex', trustTier: 'trusted', allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }),
      })
      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-overlap-trusted' && f.event.type === 'job.completed'),
      )
      const overlapFail = ws.sentFrames.find(f => f._tag === 'DaemonEvent' && f.jobId === 'job-overlap-trusted' && f.event.type === 'job.completed')
      expect(overlapFail?._tag === 'DaemonEvent' && overlapFail.event.type === 'job.completed' ? overlapFail.event.status : undefined).toBe('failed')
    }
    finally {
      await overlapHandle.stop()
      await rm(emptyOverlapDir, { recursive: true, force: true })
    }
  })

  it('redacts toolBrokerToken and truncates oversized job.completed.message to 4096 chars', async () => {
    const sockets: MockWebSocket[] = []
    let capturedToken = ''
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        capturedToken = ctx.toolBroker?.token ?? ''
        return err({
          _tag: 'Permanent',
          message: `Broker token ${capturedToken} leaked in error: ${'x'.repeat(6000)}`,
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-completed-scrub',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-scrub-completed-01',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          allowedTools: ['sentry_issues'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-scrub-completed-01' && f.event.type === 'job.completed'),
      )

      expect(capturedToken.length).toBeGreaterThan(16)
      const completed = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-scrub-completed-01' && f.event.type === 'job.completed',
      )
      expect(completed?.event.type).toBe('job.completed')
      if (completed?.event.type === 'job.completed') {
        expect(completed.event.status).toBe('failed')
        expect(completed.event.message).toBeDefined()
        expect(completed.event.message!).not.toContain(capturedToken)
        expect(completed.event.message!).toContain('[REDACTED_PRIVATE]')
        expect(completed.event.message!.length).toBeLessThanOrEqual(4096)
      }
    }
    finally {
      await handle.stop()
    }
  })

  it('fails closed when propose_patch omits diff while preserving legitimate empty proposals array as succeeded', async () => {
    const sockets: MockWebSocket[] = []
    const prompts: string[] = []
    let turnIndex = 0
    const outputs = [
      '```pulld-proposals\n{"proposals":[{"type":"propose_patch","title":"Fix bug","body":"Details"}]}\n```',
      '```pulld-proposals\n{"proposals":[]}\n```',
    ]

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        prompts.push(ctx.systemPrompt)
        return ok({ finalText: outputs[turnIndex++] ?? '', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-omitted-diff',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      for (const jobId of ['job-omitted-diff-01', 'job-empty-noop-02']) {
        ws.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: jobId,
            trustTier: 'trusted',
            allowedOutputs: ['propose_patch', 'comment'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() =>
          ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === jobId && f.event.type === 'job.completed'),
        )
      }

      const omittedDiffCompleted = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-omitted-diff-01' && f.event.type === 'job.completed',
      )
      expect(omittedDiffCompleted?.event.type).toBe('job.completed')
      expect(prompts[0]).toContain('must include a unified `diff`')
      expect(prompts[0]).not.toMatch(/omit `diff`|optional unified diff|auto-captured/)
      if (omittedDiffCompleted?.event.type === 'job.completed') {
        expect(omittedDiffCompleted.event.status).toBe('failed')
        expect(omittedDiffCompleted.event.message).toContain('propose_patch')
      }

      const emptyNoopCompleted = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-empty-noop-02' && f.event.type === 'job.completed',
      )
      expect(emptyNoopCompleted?.event.type).toBe('job.completed')
      if (emptyNoopCompleted?.event.type === 'job.completed')
        expect(emptyNoopCompleted.event.status).toBe('succeeded')
    }
    finally {
      await handle.stop()
    }
  })

  it('stops reconnecting when closed with superseded daemon code 4009', async () => {
    vi.useFakeTimers()
    const sockets: MockWebSocket[] = []
    const logs: string[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async () => ok({ finalText: '', proposals: [] }),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'http://localhost:8787',
      token: 'tok',
      daemonId: 'daemon-superseded-01',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      onLog: line => logs.push(line),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      expect(sockets).toHaveLength(1)
      sockets[0]!.open()
      sockets[0]!.close(4009, 'Superseded by newer daemon connection.')

      await vi.advanceTimersByTimeAsync(35_000)
      expect(sockets).toHaveLength(1)
      expect(logs.some(line => line.includes('4009') && line.includes('stopping reconnect'))).toBe(true)
    }
    finally {
      vi.useRealTimers()
      await handle.stop()
    }
  })

  it('gracefully drains on stop: exits immediately when idle, drains active jobs with verify/ping still processed, refuses late JobAssign, and force-aborts on timeout or force stop', async () => {
    // 1. Idle daemon exits immediately and sends DaemonDrain before closing.
    {
      const sockets: MockWebSocket[] = []
      const idleHandle = startPulldDaemon({
        relayUrl: 'https://relay.example.com',
        token: 'daemon-secret-token',
        daemonId: 'daemon-idle-drain',
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [{
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: async () => ok({ finalText: 'ok', proposals: [] }),
          resume: async () => ok({ finalText: 'ok', proposals: [] }),
        }],
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      await idleHandle.stop('Received SIGTERM')
      expect(idleHandle.isDraining()).toBe(true)
      expect(ws.sentFrames.some(f => f._tag === 'DaemonDrain' && f.reason === 'Received SIGTERM')).toBe(true)
      expect(ws.closedWith?.code).toBe(1000)
    }

    // 2. Active job finishes during drain (including verify round + ping), late JobAssign is refused cleanly, then WS closes.
    {
      const sockets: MockWebSocket[] = []
      const logs: string[] = []
      let startedResolve = (): void => {}
      const startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve
      })
      let finishTurnResolve = (): void => {}
      const finishTurnPromise = new Promise<void>((resolve) => {
        finishTurnResolve = resolve
      })
      let lateJobRan = false

      const driver: AgentDriver = {
        id: 'claude',
        probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
        run: async (ctx) => {
          if (ctx.job.id === 'job-late-assign') {
            lateJobRan = true
            return ok({ finalText: 'should never run', proposals: [] })
          }
          startedResolve()
          await finishTurnPromise
          return ok({
            sessionId: 'sess-drain-1',
            finalText: 'patch ready',
            proposals: [{
              type: 'propose_patch',
              title: 'Fix during drain',
              body: 'Drained cleanly',
              diff: '--- a/a.ts\n+++ a/a.ts\n@@ -1 +1 @@\n-a\n+b',
            }],
          })
        },
        resume: async () => ok({ finalText: 'resumed', proposals: [] }),
      }

      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.com',
        token: 'daemon-secret-token',
        daemonId: 'daemon-active-drain',
        drainTimeoutMs: 10_000,
        profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 2 },
        drivers: [driver],
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-drain-1' }) })
      await startedPromise

      // Start graceful drain while job-drain-1 is running.
      let stopFinished = false
      const stopPromise = handle.stop('Received SIGTERM').then(() => {
        stopFinished = true
      })

      expect(handle.isDraining()).toBe(true)
      expect(ws.sentFrames.some(f => f._tag === 'DaemonDrain' && f.reason === 'Received SIGTERM')).toBe(true)
      expect(logs.some(line => line.includes('Draining: waiting for 1 active job(s) to finish (timeout 10s)'))).toBe(true)
      expect(ws.closedWith).toBeNull()
      expect(stopFinished).toBe(false)

      // Late JobAssign arriving during drain is refused cleanly via typed DaemonJobRejected without running the driver.
      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-late-assign' }) })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonJobRejected'
          && f.jobId === 'job-late-assign'
          && f.reason === 'draining',
      ))
      expect(lateJobRan).toBe(false)

      // RelayPing still receives DaemonPong while draining.
      ws.receiveFromRelay({ _tag: 'RelayPing', ts: 987654 })
      expect(ws.sentFrames.some(f => f._tag === 'DaemonPong' && f.ts === 987654)).toBe(true)

      // Let the driver finish round 1 -> emits proposal -> waits for verify feedback.
      finishTurnResolve()
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-drain-1' && f.event.type === 'job.proposal',
      ))
      expect(stopFinished).toBe(false)

      // Relay sends passing JobVerifyFeedback while draining -> job completes and drain finishes cleanly.
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: 'job-drain-1',
        round: 1,
        passed: true,
        outputTail: 'ok',
      })
      await stopPromise

      expect(ws.sentFrames.some(
        f => f._tag === 'DaemonEvent'
          && f.jobId === 'job-drain-1'
          && f.event.type === 'job.completed'
          && f.event.status === 'succeeded',
      )).toBe(true)
      expect(ws.closedWith?.code).toBe(1000)
      expect(handle.activeJobIds()).toEqual([])
    }

    // 3. Drain timeout force-aborts stuck active job.
    {
      const sockets: MockWebSocket[] = []
      let aborted = false
      let startedResolve = (): void => {}
      const startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve
      })

      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.com',
        token: 'daemon-secret-token',
        daemonId: 'daemon-timeout-drain',
        drainTimeoutMs: 50,
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [{
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: async (ctx) => {
            startedResolve()
            return new Promise((resolve) => {
              ctx.signal.addEventListener('abort', () => {
                aborted = true
                resolve(err({ _tag: 'Transient', message: 'aborted' }))
              }, { once: true })
            })
          },
          resume: async () => ok({ finalText: 'ok', proposals: [] }),
        }],
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-stuck-timeout' }) })
      await startedPromise

      await handle.stop('Received SIGTERM')
      expect(aborted).toBe(true)
      expect(ws.sentFrames.some(
        f => f._tag === 'DaemonEvent'
          && f.jobId === 'job-stuck-timeout'
          && f.event.type === 'job.completed'
          && f.event.status === 'cancelled',
      )).toBe(true)
      expect(ws.closedWith?.code).toBe(1000)
    }

    // 4. Second force stop interrupts an active long drain immediately.
    {
      const sockets: MockWebSocket[] = []
      let aborted = false
      let startedResolve = (): void => {}
      const startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve
      })

      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.com',
        token: 'daemon-secret-token',
        daemonId: 'daemon-force-drain',
        drainTimeoutMs: 60_000,
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [{
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: async (ctx) => {
            startedResolve()
            return new Promise((resolve) => {
              ctx.signal.addEventListener('abort', () => {
                aborted = true
                resolve(err({ _tag: 'Transient', message: 'aborted' }))
              }, { once: true })
            })
          },
          resume: async () => ok({ finalText: 'ok', proposals: [] }),
        }],
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-stuck-force' }) })
      await startedPromise

      const firstStop = handle.stop('Received SIGTERM')
      // Trigger second signal force-abort while long 60s drain is waiting.
      await handle.stop('Received second SIGTERM', { force: true })
      await firstStop

      expect(aborted).toBe(true)
      expect(ws.sentFrames.some(
        f => f._tag === 'DaemonEvent'
          && f.jobId === 'job-stuck-force'
          && f.event.type === 'job.completed'
          && f.event.status === 'cancelled',
      )).toBe(true)
      expect(ws.closedWith?.code).toBe(1000)
    }

    // 5. Reconnecting during drain sends DaemonHello with draining: true and activeJobIds.
    {
      vi.useFakeTimers()
      const sockets: MockWebSocket[] = []
      let startedResolve = (): void => {}
      const startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve
      })
      let finishResolve = (): void => {}
      const finishPromise = new Promise<void>((resolve) => {
        finishResolve = resolve
      })

      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.com',
        token: 'daemon-secret-token',
        daemonId: 'daemon-reconnect-drain',
        drainTimeoutMs: 60_000,
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [{
          id: 'claude',
          probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
          run: async () => {
            startedResolve()
            await finishPromise
            return ok({ finalText: 'done after reconnect', proposals: [] })
          },
          resume: async () => ok({ finalText: 'ok', proposals: [] }),
        }],
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })

      try {
        const ws1 = sockets[0]!
        ws1.open()
        await vi.waitFor(() => expect(ws1.sentFrames.some(f => f._tag === 'DaemonHello')).toBe(true))

        ws1.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ id: 'job-drain-reconnect', limits: { timeoutSec: 30, maxVerifyRounds: 0 } }) })
        await startedPromise

        const stopPromise = handle.stop('Received SIGTERM')
        ws1.close(1006, 'network drop')

        await vi.advanceTimersByTimeAsync(2000)
        expect(sockets).toHaveLength(2)
        const ws2 = sockets[1]!
        ws2.open()
        await vi.waitFor(() => expect(ws2.sentFrames.some(f => f._tag === 'DaemonHello')).toBe(true))

        const hello1 = ws1.sentFrames.find(f => f._tag === 'DaemonHello')
        const hello2 = ws2.sentFrames.find(f => f._tag === 'DaemonHello')
        expect(hello2?._tag === 'DaemonHello' ? hello2.draining : undefined).toBe(true)
        expect(hello2?._tag === 'DaemonHello' ? hello2.activeJobIds : undefined).toEqual(['job-drain-reconnect'])
        expect(hello2?._tag === 'DaemonHello' ? hello2.instanceId : undefined).toBe(
          hello1?._tag === 'DaemonHello' ? hello1.instanceId : 'mismatch',
        )

        finishResolve()
        await stopPromise
        expect(ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent'
            && f.jobId === 'job-drain-reconnect'
            && f.event.type === 'job.completed'
            && f.event.status === 'succeeded',
        )).toBe(true)
        expect(ws2.closedWith?.code).toBe(1000)
      }
      finally {
        vi.useRealTimers()
      }
    }
  })

  it('adds a missing patch without going back to the raw review', async () => {
    const sockets: MockWebSocket[] = []
    const review = { type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [{ summary: 'Wrong greeting', proof: 'It says bye.', severity: 'low', confidence: 70, path: 'hello.ts', line: 1, quote: 'export' }] }
    const patch = { type: 'propose_patch', title: 'Fix greeting', body: 'Says hello.' }
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        await writeFile(join(ctx.sandbox.workspaceDir, 'hello.ts'), 'export const greeting = "hello"\n', 'utf8')
        return ok({ proposals: [], finalText: ['```pulld-proposals', JSON.stringify({ proposals: [review, patch] }), '```'].join('\n') })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-reparse',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      sandboxBackend: 'bwrap',
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({ _tag: 'JobAssign', job: makeJob({ allowedOutputs: ['post_review', 'propose_patch'], limits: { timeoutSec: 30, maxVerifyRounds: 0 } }) })
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed'))
      const proposals = ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' ? [f.event.proposal] : [])
      expect(proposals).toMatchObject([{ type: 'post_review' }, { type: 'propose_patch', title: 'Fix greeting', diff: expect.stringContaining('+export const greeting') }])
      // The quote is gone after the first check of the review. The raw answer still has it.
      expect(JSON.stringify(proposals[0])).not.toContain('quote')
    }
    finally {
      await handle.stop()
    }
  })

  describe('a review that it cannot read in full', () => {
    const readable = { summary: 'Wrong greeting', proof: 'It says bye.', severity: 'medium', confidence: 70 }
    const review = { type: 'post_review', prNumber: 7, event: 'APPROVE', body: '', comments: [], findings: [{ ...readable, severity: 'urgent' }] }
    const comment = { type: 'comment', target: 'pr', number: 7, body: 'Thanks.' }
    const merge = { type: 'enable_auto_merge', prNumber: 7 }
    const reason = 'Partial review: 1 problem could not be read in full: "Wrong greeting".'

    /** Runs one job. Each turn of the agent gives the next answer, and each check of a patch fails. */
    async function runJob(job: Partial<JobSpec>, answers: unknown[][]) {
      const sockets: MockWebSocket[] = []
      const logs: string[] = []
      const turns = answers.map(proposals => ok({ proposals: [], sessionId: 's', finalText: ['```pulld-proposals', JSON.stringify({ proposals }), '```'].join('\n') }))
      const left = [...turns]
      const handle = startPulldDaemon({
        relayUrl: 'https://relay.example.com/',
        token: 'daemon-secret',
        daemonId: 'daemon-partial',
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [{ id: 'claude', probe: async () => ({ kind: 'claude', id: 'claude', ready: true }), run: async () => left.shift()!, resume: async () => left.shift()! }],
        sandboxBackend: 'bwrap',
        onLog: line => logs.push(line),
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets.push(ws)
          return ws as unknown as WebSocket
        },
      })
      try {
        const ws = sockets[0]!
        const events = () => ws.sentFrames.flatMap(f => f._tag === 'DaemonEvent' ? [f.event] : [])
        ws.open()
        await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
        const spec = makeJob({ allowedOutputs: ['post_review', 'comment', 'enable_auto_merge'], limits: { timeoutSec: 30, maxVerifyRounds: turns.length > 1 ? turns.length : 0 }, ...job })
        ws.receiveFromRelay({ _tag: 'JobAssign', job: spec })
        for (let round = 1; round < turns.length; round++) {
          await waitFor(() => events().some(event => event.type === 'job.proposal' && event.round === round))
          ws.receiveFromRelay({ _tag: 'JobVerifyFeedback', jobId: spec.id, round, passed: false, outputTail: 'Failed test.' })
        }
        await waitFor(() => events().some(event => event.type === 'job.completed' || (event.type === 'job.proposal' && event.round === turns.length && turns.length > 1)))
        return { sent: events().flatMap(event => event.type === 'job.proposal' ? [event] : []), logs: logs.join('\n'), status: events().find(event => event.type === 'job.completed') }
      }
      finally {
        await handle.stop()
      }
    }

    it('publishes it as partial, without the merge, when the publisher can read the mark', async () => {
      const { sent, logs } = await runJob({ readsPartialReview: true }, [[review, comment, merge]])
      expect(sent.map(event => event.proposal)).toMatchObject([{ type: 'post_review', event: 'REQUEST_CHANGES' }, { type: 'comment' }])
      expect(logs).toContain(reason)
    })

    // An older Action or relay calls an open problem fixed when a review leaves it out. An owner can set metadata there.
    it.each([{}, { metadata: { readsPartialReview: true } }])('refuses it when the publisher does not say that it can read the mark: %o', async (job) => {
      const { sent, logs, status } = await runJob(job, [[review, comment, merge]])
      expect(sent).toEqual([])
      expect(status).toMatchObject({ status: 'failed' })
      expect(logs).not.toContain('Partial review')
    })

    it('passes on a text without a list of problems, and claims nothing about it', async () => {
      const { findings: _findings, ...text } = { ...review, body: 'The fee is added twice.' }
      const { sent, status } = await runJob({ readsPartialReview: true }, [[text, comment, merge]])
      expect(sent.map(event => event.proposal.type)).toEqual(['post_review', 'comment'])
      expect(sent[0]!.proposal).toMatchObject({ body: 'The fee is added twice.' })
      expect(sent[0]!.proposal).not.toHaveProperty('findings')
      expect(status).toMatchObject({ status: 'succeeded' })
      // Without words, there is nothing to show.
      expect((await runJob({ readsPartialReview: true }, [[{ ...text, body: '' }]])).status).toMatchObject({ status: 'failed' })
    })

    // Here the merge is the work, and the review is only an extra.
    it('leaves another job as it was', async () => {
      const { sent } = await runJob({ trigger: 'issue_comment', readsPartialReview: true }, [[review, comment, merge]])
      expect(sent.map(event => event.proposal.type)).toEqual(['comment', 'enable_auto_merge'])
    })

    it('keeps a lost warning after a failed patch check too', async () => {
      const patch = { type: 'propose_patch', title: 'fix: greet', body: 'Says hello.', diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new', targetPrNumber: 7 }
      const clean = { ...review, findings: [readable] }
      const { sent } = await runJob(
        { trustTier: 'trusted', allowedOutputs: ['post_review', 'comment', 'propose_patch'], readsPartialReview: true },
        [[clean, patch], [clean, patch, { type: 'comment', body: 'Do not merge. Auth is bypassed.' }]],
      )
      const [first, second] = sent.filter(event => event.proposal.type === 'post_review')
      expect(first).toMatchObject({ round: 1, proposal: { event: 'APPROVE' } })
      expect(second).toMatchObject({ round: 2, proposal: { event: 'REQUEST_CHANGES' } })
      expect(JSON.stringify(second)).toContain('comment: Do not merge. Auth is bypassed.')
    })
  })

  it('auto-captures workspaceDiff from external sealed baseline git edits, logs rejectedReasons on partial rejection, and gates job.round_ready on relay capability', async () => {
    const sockets: MockWebSocket[] = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        expect(ctx.sandbox.gitBaseline).toBeDefined()
        expect(ctx.systemPrompt).toContain('omit `diff`')
        expect(existsSync(join(ctx.sandbox.workspaceDir, '.git'))).toBe(false)
        await writeFile(join(ctx.sandbox.workspaceDir, 'hello.ts'), 'export const greeting = "hello"\n', 'utf8')
        await writeFile(join(ctx.sandbox.workspaceDir, '.pulld-ignore.txt'), 'metadata\n', 'utf8')
        return ok({
          sessionId: 'sess-autodiff',
          proposals: [],
          finalText: [
            '```pulld-proposals',
            JSON.stringify({
              proposals: [
                { type: 'propose_patch', title: 'Add greeting', body: 'Adds hello.ts' },
                { type: 'set_labels', number: 1, add: ['not-allowed'] },
              ],
            }),
            '```',
          ].join('\n'),
        })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-autodiff',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      sandboxBackend: 'bwrap',
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // 1. Legacy v1 RelayWelcome without capabilities -> MUST NOT emit job.round_ready
      ws.receiveFromRelay({
        _tag: 'RelayWelcome',
        version: 1,
        daemonId: 'daemon-autodiff',
        pool: 'default',
      })
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-autodiff-v1',
          trustTier: 'trusted',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-autodiff-v1' && f.event.type === 'job.completed'),
      )
      const v1Events = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> => f._tag === 'DaemonEvent' && f.jobId === 'job-autodiff-v1')
        .map(f => f.event)
      expect(v1Events.some(e => e.type === 'job.round_ready')).toBe(false)

      // 2. Upgraded RelayWelcome advertising capabilities: ['round_ready'] -> emits job.round_ready
      ws.receiveFromRelay({
        _tag: 'RelayWelcome',
        version: 1,
        daemonId: 'daemon-autodiff',
        pool: 'default',
        capabilities: ['round_ready'],
      })
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-autodiff-01',
          trustTier: 'trusted',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-autodiff-01' && f.event.type === 'job.completed'),
      )

      const jobEvents = ws.sentFrames
        .filter((f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> => f._tag === 'DaemonEvent' && f.jobId === 'job-autodiff-01')
        .map(f => f.event)

      const patchEvent = jobEvents.find(e => e.type === 'job.proposal')
      expect(patchEvent?.type).toBe('job.proposal')
      if (patchEvent?.type === 'job.proposal' && patchEvent.proposal.type === 'propose_patch') {
        expect(patchEvent.proposal.diff).toContain('diff --git a/hello.ts b/hello.ts')
        expect(patchEvent.proposal.diff).toContain('+export const greeting = "hello"')
        expect(patchEvent.proposal.diff).not.toContain('.pulld-ignore.txt')
      }

      const roundReady = jobEvents.find(e => e.type === 'job.round_ready')
      expect(roundReady).toEqual({
        type: 'job.round_ready',
        round: 1,
        proposalCount: 1,
      })

      const warningLog = jobEvents.find(e => e.type === 'agent.log' && e.stream === 'system' && e.summary.includes('Dropped 1 invalid proposal'))
      expect(warningLog).toBeDefined()
    }
    finally {
      await handle.stop()
    }
  })

  it('honors per-tool ToolDescriptor.timeoutMs in local tool broker instead of hardcoded default timeout', async () => {
    const sockets: MockWebSocket[] = []
    let observedStatus = 0
    let observedBody = ''

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx: DriverRunContext) => {
        const broker = ctx.toolBroker!
        const body = JSON.stringify({ tool: 'fast-timeout-tool', args: {} })
        if (broker.socketPath) {
          const res = await new Promise<{ status: number, body: string }>((resolvePromise, rejectPromise) => {
            const req = httpRequest({
              socketPath: broker.socketPath,
              path: '/call',
              method: 'POST',
              headers: {
                'authorization': `Bearer ${broker.token}`,
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(body, 'utf8')),
              },
            }, (r) => {
              const chunks: Buffer[] = []
              r.on('data', (chunk: Buffer) => chunks.push(chunk))
              r.on('end', () => resolvePromise({ status: r.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
            })
            req.on('error', rejectPromise)
            req.write(body)
            req.end()
          })
          observedStatus = res.status
          observedBody = res.body
        }
        else {
          const res = await fetch(`${broker.url}/call`, {
            method: 'POST',
            headers: { 'authorization': `Bearer ${broker.token}`, 'content-type': 'application/json' },
            body,
          })
          observedStatus = res.status
          observedBody = await res.text()
        }
        return ok({ finalText: 'done', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-tool-timeout',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      toolCallTimeoutMs: 10_000,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-tool-timeout-01',
          trustTier: 'trusted',
          allowedTools: ['fast-timeout-tool'],
          toolDescriptors: [{ name: 'fast-timeout-tool', description: 'Fast tool.', timeoutMs: 80 }],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-tool-timeout-01' && f.event.type === 'job.completed'),
      )

      expect(observedStatus).toBe(504)
      expect(observedBody).toContain('timed out after 80ms')
    }
    finally {
      await handle.stop()
    }
  })

  it('tracks failed Docker container removals after job cleanup and retries until removal succeeds', async () => {
    const sockets: MockWebSocket[] = []
    const removalCalls: string[] = []
    let failInitialRemoval = true

    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: async (ctx) => {
        // Trigger wrapCommand so prepareJobSandbox registers a Docker container ID.
        ctx.sandbox.wrapCommand?.('codex', ['exec', '-'], {})
        return ok({ finalText: 'done', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const logs: string[] = []
    const retryStateDir = await mkdtemp(join(tmpdir(), 'pulld-daemon-retry-state-'))
    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-docker-retry',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      sandboxBackend: 'docker',
      dockerImage: 'custom/pulld:v1',
      stateDir: retryStateDir,
      containerCleanupRetryDelayMs: 25,
      removeContainer: async (name) => {
        removalCalls.push(name)
        if (failInitialRemoval) {
          failInitialRemoval = false
          return false
        }
        return true
      },
      onLog: line => logs.push(line),
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-docker-retry-01',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })

      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-docker-retry-01' && f.event.type === 'job.completed'),
      )

      // Initial cleanup failed, so the daemon schedules a retry and succeeds on attempt 2.
      await waitFor(() => removalCalls.length >= 2)
      expect(removalCalls).toHaveLength(2)
      expect(removalCalls[0]).toBe(removalCalls[1])
      expect(logs.some(line => line.includes('Scheduling retry to remove Docker container'))).toBe(true)
    }
    finally {
      await handle.stop()
      await rm(retryStateDir, { recursive: true, force: true })
    }
  })

  it('preserves containers added concurrently while an earlier container cleanup retry pass is in flight', async () => {
    const sockets: MockWebSocket[] = []
    const attemptsByContainer = new Map<string, number>()
    let releaseRetryA: (() => void) | undefined
    let retryAStarted = false
    const concurrentStateDir = await mkdtemp(join(tmpdir(), 'pulld-daemon-conc-state-'))

    const driver: AgentDriver = {
      id: 'codex',
      probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
      run: async (ctx) => {
        ctx.sandbox.wrapCommand?.('codex', ['exec', '-'], {})
        return ok({ finalText: 'done', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-docker-concurrent-retry',
      profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 2 },
      drivers: [driver],
      sandboxBackend: 'docker',
      dockerImage: 'custom/pulld:v1',
      stateDir: concurrentStateDir,
      containerCleanupRetryDelayMs: 25,
      removeContainer: async (name) => {
        const count = (attemptsByContainer.get(name) ?? 0) + 1
        attemptsByContainer.set(name, count)
        if (count === 1)
          return false
        if (name.includes('job-conc-a') && count === 2) {
          retryAStarted = true
          await new Promise<void>((resolve) => {
            releaseRetryA = resolve
          })
          return true
        }
        return true
      },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // Job A finishes and enters pendingContainerCleanups; wait until its retry pass is mid-await.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-conc-a',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => retryAStarted)

      // While Job A's retry is in flight, Job B finishes and fails its initial removal.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-conc-b',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() =>
        ws.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-conc-b' && f.event.type === 'job.completed'),
      )

      // Release Job A's in-flight retry; Job B must remain tracked and get retried to completion.
      releaseRetryA?.()
      await waitFor(() => {
        const bKey = [...attemptsByContainer.keys()].find(k => k.includes('job-conc-b'))
        return Boolean(bKey && (attemptsByContainer.get(bKey) ?? 0) >= 2)
      })
      const aKey = [...attemptsByContainer.keys()].find(k => k.includes('job-conc-a'))!
      const bKey = [...attemptsByContainer.keys()].find(k => k.includes('job-conc-b'))!
      expect(attemptsByContainer.get(aKey)).toBe(2)
      expect(attemptsByContainer.get(bKey)).toBe(2)
    }
    finally {
      await handle.stop()
      await rm(concurrentStateDir, { recursive: true, force: true })
    }
  })

  it('persists unremoved Docker container IDs across daemon restarts and sweeps them on startup', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-daemon-persist-state-'))
    const pendingFile = join(stateDir, 'pending-containers.json')
    try {
      // Run 1: container ID is persisted to 0600 JSON BEFORE launch (inside wrapCommand),
      // and remains persisted across failed cleanup/shutdown.
      const sockets1: MockWebSocket[] = []
      let capturedContainerId = ''
      let persistedBeforeLaunch: Array<{ containerId: string, ownerPid: number, daemonId: string }> = []
      const driver: AgentDriver = {
        id: 'codex',
        probe: async () => ({ kind: 'codex', id: 'codex', ready: true }),
        run: async (ctx) => {
          const wrapped = ctx.sandbox.wrapCommand?.('codex', ['exec', '-'], {})
          if (wrapped) {
            capturedContainerId = wrapped.args[wrapped.args.indexOf('--name') + 1] ?? ''
            // Must already be persisted on disk synchronously before spawn launches docker run.
            if (existsSync(pendingFile))
              persistedBeforeLaunch = JSON.parse(await readFile(pendingFile, 'utf8')) as Array<{ containerId: string, ownerPid: number, daemonId: string }>
          }
          return ok({ finalText: 'done', proposals: [] })
        },
        resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
      }

      const handle1 = startPulldDaemon({
        relayUrl: 'https://relay.example.com/',
        token: 'daemon-secret',
        daemonId: 'daemon-persist-1',
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [driver],
        sandboxBackend: 'docker',
        dockerImage: 'custom/pulld:v1',
        stateDir,
        containerCleanupRetryDelayMs: 60_000,
        removeContainer: async () => false,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets1.push(ws)
          return ws as unknown as WebSocket
        },
      })

      const ws1 = sockets1[0]!
      ws1.open()
      await waitFor(() => ws1.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws1.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-persist-01',
          backend: 'codex',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() =>
        ws1.sentFrames.some(f => f._tag === 'DaemonEvent' && f.jobId === 'job-persist-01' && f.event.type === 'job.completed'),
      )
      await handle1.stop()

      expect(capturedContainerId).toMatch(/^pulld-job-persist-01-/)
      const expectedRecord = { containerId: capturedContainerId, ownerPid: process.pid, daemonId: 'daemon-persist-1' }
      expect(persistedBeforeLaunch).toEqual([expectedRecord])
      expect(existsSync(pendingFile)).toBe(true)
      const fileStat = await stat(pendingFile)
      expect(fileStat.mode & 0o777).toBe(0o600)
      expect(JSON.parse(await readFile(pendingFile, 'utf8'))).toEqual([expectedRecord])
      // Atomic rename leaves zero stray .tmp files behind in stateDir.
      expect((await readdir(stateDir)).sort()).toEqual(['lane-usage.json', 'pending-containers.json'])

      // Add an active sibling daemon container alongside the dead daemon's container:
      // startup sweep must ONLY remove the dead PID's container and keep the live sibling's untouched.
      const liveSiblingRecord = { containerId: 'pulld-live-sibling-1234', ownerPid: 11111, daemonId: 'daemon-sibling-live' }
      const deadOwnerRecord = { containerId: capturedContainerId, ownerPid: 22222, daemonId: 'daemon-persist-1' }
      await writeFile(pendingFile, `${JSON.stringify([liveSiblingRecord, deadOwnerRecord], null, 2)}\n`, { mode: 0o600 })

      // Run 2: restarted daemon sweeps ONLY dead ownerPid (22222) and preserves live sibling (11111).
      const swept: string[] = []
      const handle2 = startPulldDaemon({
        relayUrl: 'https://relay.example.com/',
        token: 'daemon-secret',
        daemonId: 'daemon-persist-2',
        profile: DEFAULT_DAEMON_PROFILE,
        drivers: [driver],
        sandboxBackend: 'docker',
        dockerImage: 'custom/pulld:v1',
        stateDir,
        isPidAlive: pid => pid === 11111,
        removeContainer: async (name) => {
          swept.push(name)
          return true
        },
        createWebSocket: url => new MockWebSocket(url) as unknown as WebSocket,
      })

      try {
        await waitFor(() => swept.includes(capturedContainerId))
        expect(swept).toEqual([capturedContainerId])
        expect(swept).not.toContain('pulld-live-sibling-1234')
        expect(existsSync(pendingFile)).toBe(true)
        expect(JSON.parse(await readFile(pendingFile, 'utf8'))).toEqual([liveSiblingRecord])
      }
      finally {
        await handle2.stop()
      }
    }
    finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('stops verify retries early when a later round repeats the same normalized failure', async () => {
    const sockets: MockWebSocket[] = []
    const resumeCalls: Array<{ round: number, feedback: VerifyFeedback }> = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async () => ok({
        sessionId: 'sess-repeat-1',
        finalText: 'round 1',
        proposals: [{
          type: 'propose_patch',
          title: 'Fix attempt 1',
          body: 'attempt 1',
          diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+try1',
        }],
      }),
      resume: async (ctx, sessionId, feedback) => {
        resumeCalls.push({ round: ctx.round, feedback })
        return ok({
          sessionId,
          finalText: `round ${ctx.round}`,
          proposals: [{
            type: 'propose_patch',
            title: `Fix attempt ${ctx.round}`,
            body: `attempt ${ctx.round}`,
            diff: `--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+try${ctx.round}`,
          }],
        })
      },
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret-token',
      daemonId: 'daemon-repeat-stop',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const job = makeJob({
        id: 'job-repeat-stop',
        limits: { timeoutSec: 60, maxVerifyRounds: 3 },
      })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 1,
      ))

      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 1,
        passed: false,
        outputTail: 'FAIL test/auth.test.ts (120ms): AssertionError: expected /login',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.event.type === 'job.proposal' && f.event.round === 2,
      ))

      // Round 2 returns the same failure with a different timing duration -> should stop before round 3
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 2,
        passed: false,
        outputTail: 'FAIL test/auth.test.ts (45ms): AssertionError: expected /login',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.event.type === 'job.completed',
      ))

      expect(resumeCalls).toHaveLength(1)
      expect(ws.sentFrames.some(
        f => f._tag === 'DaemonEvent'
          && f.event.type === 'agent.log'
          && f.event.stream === 'system'
          && f.event.summary.includes('repeated the same failure as round 1'),
      )).toBe(true)
    }
    finally {
      await handle.stop('done')
    }
  })

  it('keeps retrying truncated verify outputs and forwards prior failure summaries when errors differ', async () => {
    const sockets: MockWebSocket[] = []
    const resumeCalls: Array<{ jobId: string, round: number, feedback: VerifyFeedback }> = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async ctx => ok({
        sessionId: `sess-${ctx.job.id}`,
        finalText: 'round 1',
        proposals: [{
          type: 'propose_patch',
          title: 'Fix attempt 1',
          body: 'attempt 1',
          diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+try1',
        }],
      }),
      resume: async (ctx, sessionId, feedback) => {
        resumeCalls.push({ jobId: ctx.job.id, round: ctx.round, feedback })
        return ok({
          sessionId,
          finalText: `round ${ctx.round}`,
          proposals: [{
            type: 'propose_patch',
            title: `Fix attempt ${ctx.round}`,
            body: `attempt ${ctx.round}`,
            diff: `--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+try${ctx.round}`,
          }],
        })
      },
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret-token',
      daemonId: 'daemon-converge-retries',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      // Case 1: truncated outputs never false-match as duplicate failures and allow round 3
      const jobTruncated = makeJob({
        id: 'job-truncated-verify',
        limits: { timeoutSec: 60, maxVerifyRounds: 3 },
      })
      ws.receiveFromRelay({ _tag: 'JobAssign', job: jobTruncated })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobTruncated.id && f.event.type === 'job.proposal' && f.event.round === 1,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobTruncated.id,
        round: 1,
        passed: false,
        outputTail: 'FAIL long output prefix\n...[truncated]',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobTruncated.id && f.event.type === 'job.proposal' && f.event.round === 2,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobTruncated.id,
        round: 2,
        passed: false,
        outputTail: 'FAIL long output prefix\n...[truncated]',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobTruncated.id && f.event.type === 'job.proposal' && f.event.round === 3,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobTruncated.id,
        round: 3,
        passed: true,
        outputTail: 'PASS',
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobTruncated.id && f.event.type === 'job.completed',
      ))
      expect(resumeCalls.filter(c => c.jobId === jobTruncated.id)).toHaveLength(2)

      // Case 2: distinct failures on round 1 and round 2 proceed to round 3 with priorFailures attached
      const jobConverge = makeJob({
        id: 'job-converge-dead-ends',
        limits: { timeoutSec: 60, maxVerifyRounds: 3 },
      })
      ws.receiveFromRelay({ _tag: 'JobAssign', job: jobConverge })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobConverge.id && f.event.type === 'job.proposal' && f.event.round === 1,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobConverge.id,
        round: 1,
        passed: false,
        outputTail: 'FAIL test/a.test.ts: missing export foo',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobConverge.id && f.event.type === 'job.proposal' && f.event.round === 2,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobConverge.id,
        round: 2,
        passed: false,
        outputTail: 'FAIL test/b.test.ts: wrong return type bar',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobConverge.id && f.event.type === 'job.proposal' && f.event.round === 3,
      ))
      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: jobConverge.id,
        round: 3,
        passed: true,
        outputTail: 'PASS all tests',
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === jobConverge.id && f.event.type === 'job.completed',
      ))

      const convergeResumes = resumeCalls.filter(c => c.jobId === jobConverge.id)
      expect(convergeResumes).toHaveLength(2)
      expect(convergeResumes[0]!.feedback.priorFailures).toBeUndefined()
      expect(convergeResumes[1]!.feedback.priorFailures).toEqual([
        { round: 1, summary: 'FAIL test/a.test.ts: missing export foo' },
      ])
    }
    finally {
      await handle.stop('done')
    }
  })

  it('acknowledges JobAssign with job.claimed BEFORE slow snapshot download finishes and includes assignmentToken', async () => {
    const sockets: MockWebSocket[] = []
    let releaseDownload!: () => void
    let markDownloadStarted!: () => void
    const downloadGate = new Promise<void>((resolve) => {
      releaseDownload = resolve
    })
    const downloadStarted = new Promise<void>((resolve) => {
      markDownloadStarted = resolve
    })

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async () => ok({ sessionId: 'sess-early-claim', finalText: 'done', proposals: [] }),
      resume: async () => ok({ sessionId: 'sess-early-claim', finalText: 'done', proposals: [] }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.test',
      token: 'tok-early-claim',
      daemonId: 'daemon-early-claim',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      fetch: async () => {
        markDownloadStarted()
        await downloadGate
        return new Response(new Uint8Array(0), { status: 404 })
      },
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        snapshotToken: 'cap-token-early-claim-1234567890abcdef',
        job: makeJob({
          id: 'job-early-claim-01',
          snapshotUrl: 'https://relay.example.test/v1/snapshots/snap-slow?jobId=job-early-claim-01',
        }),
      })

      // Wait until downloadSnapshot has started, while still blocked on downloadGate!
      await downloadStarted

      // `job.claimed` MUST already have been sent BEFORE slow snapshot download finishes!
      const claimFrame = ws.sentFrames.find(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-early-claim-01' && f.event.type === 'job.claimed',
      )
      expect(claimFrame).toBeDefined()
      expect(claimFrame?._tag === 'DaemonEvent' ? claimFrame.assignmentToken : undefined).toBe('cap-token-early-claim-1234567890abcdef')

      releaseDownload()
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-early-claim-01' && f.event.type === 'job.completed',
      ))
    }
    finally {
      releaseDownload()
      await handle.stop('done')
    }
  })

  it('stops verify retries immediately when JobVerifyFeedback marks retryable: false', async () => {
    const sockets: MockWebSocket[] = []
    const resumeCalls: Array<{ round: number, feedback: VerifyFeedback }> = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async () => ok({
        sessionId: 'sess-typed-nonretry',
        finalText: 'round 1',
        proposals: [{
          type: 'propose_patch',
          title: 'Fix attempt 1',
          body: 'attempt 1',
          diff: '--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+try1',
        }],
      }),
      resume: async (ctx, sessionId, feedback) => {
        resumeCalls.push({ round: ctx.round, feedback })
        return ok({ sessionId, finalText: 'unexpected retry', proposals: [] })
      },
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret-token',
      daemonId: 'daemon-typed-nonretry',
      profile: DEFAULT_DAEMON_PROFILE,
      drivers: [driver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      const job = makeJob({
        id: 'job-typed-nonretry',
        limits: { timeoutSec: 60, maxVerifyRounds: 3 },
      })
      ws.receiveFromRelay({ _tag: 'JobAssign', job })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === job.id && f.event.type === 'job.proposal' && f.event.round === 1,
      ))

      ws.receiveFromRelay({
        _tag: 'JobVerifyFeedback',
        jobId: job.id,
        round: 1,
        passed: false,
        outputTail: 'Cannot run verify command without workspaceDir.',
        retryable: false,
      })

      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === job.id && f.event.type === 'job.completed',
      ))

      expect(resumeCalls).toHaveLength(0)
      expect(ws.sentFrames.some(
        f => f._tag === 'DaemonEvent'
          && f.jobId === job.id
          && f.event.type === 'agent.log'
          && f.event.stream === 'system'
          && f.event.summary.includes('non-retryable'),
      )).toBe(true)
    }
    finally {
      await handle.stop('done')
    }
  })

  it('enforces allowedLanes, per-lane driverOrder/models, per-lane maxConcurrency, and untrusted review-lane invariant', async () => {
    const sockets: MockWebSocket[] = []
    const runs: Array<{ jobId: string, driver: string, model?: string }> = []
    let releasePatch1!: () => void

    const claudeDriver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        runs.push({ jobId: ctx.job.id, driver: 'claude', ...(ctx.model ? { model: ctx.model } : {}) })
        if (ctx.job.id === 'job-patch-1') {
          await new Promise<void>((resolve) => {
            releasePatch1 = resolve
          })
        }
        return ok({ sessionId: `s-${ctx.job.id}`, finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const httpDriver: AgentDriver = {
      id: 'http',
      probe: async () => ({ kind: 'http', id: 'http', ready: true }),
      run: async (ctx) => {
        runs.push({ jobId: ctx.job.id, driver: 'http', ...(ctx.model ? { model: ctx.model } : {}) })
        return ok({ sessionId: `s-${ctx.job.id}`, finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    // 1. Daemon restricted to allowedLanes: ['review'] refuses trusted patch jobs, allows review + untrusted.
    const reviewOnlySockets: MockWebSocket[] = []
    const reviewOnlyHandle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-review-only',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        allowedLanes: ['review'],
      },
      drivers: [claudeDriver, httpDriver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        reviewOnlySockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    try {
      const ws = reviewOnlySockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        snapshotToken: 'tok-patch-denied',
        job: makeJob({
          id: 'job-patch-denied',
          trustTier: 'trusted',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['propose_patch'],
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-patch-denied' && f.event.type === 'job.completed',
      ))
      const deniedFrame = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-patch-denied' && f.event.type === 'job.completed',
      )!
      expect(deniedFrame.assignmentToken).toBe('tok-patch-denied')
      expect(deniedFrame.event.type === 'job.completed' && deniedFrame.event.status).toBe('failed')
      expect(deniedFrame.event.type === 'job.completed' && deniedFrame.event.message).toBe('Daemon does not allow "patch" lane jobs.')

      // Untrusted job claiming repair + propose_patch STILL maps to review lane and runs!
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-untrusted-repair',
          trustTier: 'untrusted',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['comment', 'propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-untrusted-repair' && f.event.type === 'job.completed',
      ))
      const untrustedCompleted = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-untrusted-repair' && f.event.type === 'job.completed',
      )!
      expect(untrustedCompleted.event.type === 'job.completed' && untrustedCompleted.event.status).toBe('succeeded')
    }
    finally {
      await reviewOnlyHandle.stop('done')
    }

    // 2. Per-lane driverOrder, models, and per-lane maxConcurrency rejection (`at_capacity`).
    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-lanes-routing',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        concurrency: 3,
        driverOrder: ['claude', 'http'],
        models: { claude: 'claude-sonnet-4-6', http: 'qwen' },
        lanes: {
          review: {
            driverOrder: ['http', 'claude'],
            models: { http: 'qwen-small' },
            maxConcurrency: 2,
          },
          patch: {
            driverOrder: ['claude', 'http'],
            models: { claude: 'claude-opus-4-6' },
            maxConcurrency: 1,
          },
        },
      },
      drivers: [claudeDriver, httpDriver],
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })
    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      const helloFrame = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonHello' }> => f._tag === 'DaemonHello',
      )!
      expect(helloFrame.laneLimits).toEqual({ review: 2, patch: 1 })

      // Start patch job 1 (occupies patch lane's 1 slot).
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-patch-1',
          trustTier: 'trusted',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => runs.some(r => r.jobId === 'job-patch-1'))

      // Second patch job gets clean DaemonJobRejected at_capacity with lane: 'patch' (requeues without starving review lane).
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-patch-2',
          trustTier: 'trusted',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonJobRejected' && f.jobId === 'job-patch-2' && f.reason === 'at_capacity' && f.lane === 'patch',
      ))

      // Concurrent review job STILL runs on http with review lane model!
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-review-1',
          trustTier: 'trusted',
          trigger: 'pr_review',
          backend: 'auto',
          allowedOutputs: ['post_review', 'comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-review-1' && f.event.type === 'job.completed',
      ))

      releasePatch1()
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-patch-1' && f.event.type === 'job.completed',
      ))

      expect(runs.find(r => r.jobId === 'job-patch-1')).toEqual({
        jobId: 'job-patch-1',
        driver: 'claude',
        model: 'claude-opus-4-6',
      })
      expect(runs.find(r => r.jobId === 'job-review-1')).toEqual({
        jobId: 'job-review-1',
        driver: 'http',
        model: 'qwen-small',
      })
    }
    finally {
      await handle.stop('done')
    }
  })

  it('persists daily lane budgets atomically across restarts, resets on new UTC day, and enforces degraded priority deferral', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-lane-budget-'))
    let fakeNow = Date.UTC(2026, 11, 14, 12, 0, 0)
    let failClaudeCapacity = false
    const executedJobs: string[] = []

    const claudeDriver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        if (failClaudeCapacity)
          return err({ _tag: 'Capacity', message: 'Claude rate limited' })
        executedJobs.push(`${ctx.job.id}:claude`)
        return ok({ sessionId: `s-${ctx.job.id}`, finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }
    const httpDriver: AgentDriver = {
      id: 'http',
      probe: async () => ({ kind: 'http', id: 'http', ready: true }),
      run: async (ctx) => {
        executedJobs.push(`${ctx.job.id}:http`)
        return ok({ sessionId: `s-${ctx.job.id}`, finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      driverOrder: ['claude', 'http'],
      lanes: {
        patch: {
          driverOrder: ['claude', 'http'],
          maxJobsPerDay: 1,
          minPriorityWhenDegraded: 10,
        },
        review: {
          driverOrder: ['claude', 'http'],
          minPriorityWhenDegraded: 5,
        },
      },
    }

    try {
      // Run 1: exhaust patch lane daily budget (1/1) and verify atomic 0o600 persistence.
      const sockets1: MockWebSocket[] = []
      const handle1 = startPulldDaemon({
        relayUrl: 'https://relay.example.com/',
        token: 'daemon-secret',
        daemonId: 'daemon-budget-1',
        profile,
        drivers: [claudeDriver, httpDriver],
        stateDir,
        now: () => fakeNow,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets1.push(ws)
          return ws as unknown as WebSocket
        },
      })
      try {
        const ws1 = sockets1[0]!
        ws1.open()
        await waitFor(() => ws1.sentFrames.some(f => f._tag === 'DaemonHello'))

        ws1.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-budget-1',
            trigger: 'repair',
            backend: 'auto',
            allowedOutputs: ['propose_patch'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws1.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-budget-1' && f.event.type === 'job.completed',
        ))

        ws1.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-budget-2',
            trigger: 'repair',
            backend: 'auto',
            allowedOutputs: ['propose_patch'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws1.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-budget-2' && f.event.type === 'job.completed',
        ))
        const deferred2 = ws1.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.jobId === 'job-budget-2' && f.event.type === 'job.completed',
        )!
        expect(deferred2.event.type === 'job.completed' && deferred2.event.status).toBe('cancelled')
        expect(deferred2.event.type === 'job.completed' && deferred2.event.message).toBe(
          '[pulld:deferred:daily_budget] Daily patch lane budget reached (1/1).',
        )

        const usageFile = join(stateDir, 'lane-usage.json')
        expect(existsSync(usageFile)).toBe(true)
        expect((await stat(stateDir)).mode & 0o777).toBe(0o700)
        expect((await stat(usageFile)).mode & 0o777).toBe(0o600)
        expect(JSON.parse(await readFile(usageFile, 'utf8'))).toEqual({
          '2026-12-14': { review: 0, patch: 1 },
        })
      }
      finally {
        await handle1.stop('done')
      }

      // Run 2: restart on same UTC day -> budget still exhausted; advance to next UTC day -> resets;
      // then trigger Capacity cooldown on primary driver and verify degraded_priority deferral.
      const sockets2: MockWebSocket[] = []
      const handle2 = startPulldDaemon({
        relayUrl: 'https://relay.example.com/',
        token: 'daemon-secret',
        daemonId: 'daemon-budget-2',
        profile,
        drivers: [claudeDriver, httpDriver],
        stateDir,
        now: () => fakeNow,
        createWebSocket: (url) => {
          const ws = new MockWebSocket(url)
          sockets2.push(ws)
          return ws as unknown as WebSocket
        },
      })
      try {
        const ws2 = sockets2[0]!
        ws2.open()
        await waitFor(() => ws2.sentFrames.some(f => f._tag === 'DaemonHello'))

        // Still same UTC date -> deferred!
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-budget-restart',
            trigger: 'repair',
            backend: 'auto',
            allowedOutputs: ['propose_patch'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-budget-restart' && f.event.type === 'job.completed',
        ))
        const deferredRestart = ws2.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.jobId === 'job-budget-restart' && f.event.type === 'job.completed',
        )!
        expect(deferredRestart.event.type === 'job.completed' && deferredRestart.event.status).toBe('cancelled')

        // Advance to next UTC day (2026-12-15) -> patch budget resets!
        fakeNow = Date.UTC(2026, 11, 15, 0, 1, 0)
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-budget-nextday',
            trigger: 'repair',
            backend: 'auto',
            allowedOutputs: ['propose_patch'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-budget-nextday' && f.event.type === 'job.completed',
        ))
        expect(executedJobs).toContain('job-budget-nextday:claude')

        // Trigger rate-limit cooldown on primary driver (claude); review job fails over to http.
        failClaudeCapacity = true
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-trigger-cooldown',
            trigger: 'pr_review',
            backend: 'auto',
            priority: 10,
            allowedOutputs: ['comment'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-trigger-cooldown' && f.event.type === 'job.completed',
        ))
        expect(executedJobs).toContain('job-trigger-cooldown:http')

        // Now primary driver (claude) is in cooldown: low-priority review job (0 < 5) is deferred!
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-degraded-low',
            trigger: 'pr_review',
            backend: 'auto',
            priority: 0,
            allowedOutputs: ['comment'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-degraded-low' && f.event.type === 'job.completed',
        ))
        const degradedFrame = ws2.sentFrames.find(
          (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
            f._tag === 'DaemonEvent' && f.jobId === 'job-degraded-low' && f.event.type === 'job.completed',
        )!
        expect(degradedFrame.event.type === 'job.completed' && degradedFrame.event.status).toBe('cancelled')
        expect(degradedFrame.event.type === 'job.completed' && degradedFrame.event.message).toContain(
          '[pulld:deferred:degraded_priority]',
        )

        // High-priority review job (10 >= 5) runs on fallback driver (http)!
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-degraded-high',
            trigger: 'pr_review',
            backend: 'auto',
            priority: 10,
            allowedOutputs: ['comment'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-degraded-high' && f.event.type === 'job.completed',
        ))
        expect(executedJobs).toContain('job-degraded-high:http')

        // Explicit backend: 'http' job is NOT deferred by claude cooldown (http is healthy).
        ws2.receiveFromRelay({
          _tag: 'JobAssign',
          job: makeJob({
            id: 'job-degraded-explicit-http',
            trigger: 'pr_review',
            backend: 'http',
            priority: 0,
            allowedOutputs: ['comment'],
            limits: { timeoutSec: 30, maxVerifyRounds: 0 },
          }),
        })
        await waitFor(() => ws2.sentFrames.some(
          f => f._tag === 'DaemonEvent' && f.jobId === 'job-degraded-explicit-http' && f.event.type === 'job.completed',
        ))
        expect(executedJobs).toContain('job-degraded-explicit-http:http')
      }
      finally {
        await handle2.stop('done')
      }
    }
    finally {
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('serves status, pause, and resume over the local Unix control socket and cleans up on stop', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'pulld-ctrl-daemon-'))
    const socketPath = join(stateDir, 'control.sock')
    const sockets: MockWebSocket[] = []

    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'v1' }),
      run: async ctx => ok({ sessionId: `s-${ctx.job.id}`, finalText: 'ok', proposals: [] }),
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-ctrl-1',
      pool: 'laptop-pool',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        mode: 'laptop',
        lanes: {
          patch: { paused: true, maxJobsPerDay: 5 },
          review: { maxJobsPerDay: 20 },
        },
      },
      drivers: [driver],
      stateDir,
      controlSocketPath: socketPath,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      await handle.controlReady
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({ _tag: 'RelayWelcome', version: 1, daemonId: 'daemon-ctrl-1', pool: 'laptop-pool' })

      // Initial patch lane is paused from profile -> job is deferred.
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-ctrl-paused',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-ctrl-paused' && f.event.type === 'job.completed',
      ))
      const pausedCompleted = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-ctrl-paused' && f.event.type === 'job.completed',
      )!
      expect(pausedCompleted.event.type === 'job.completed' && pausedCompleted.event.message).toContain('[pulld:deferred:paused]')

      const status1 = await requestControl({ path: socketPath, command: 'status', args: {} })
      expect(status1?._tag).toBe('Ok')
      if (status1?._tag === 'Ok') {
        const s = status1.value as Record<string, unknown>
        expect(s.daemonId).toBe('daemon-ctrl-1')
        expect(s.pool).toBe('laptop-pool')
        expect(s.mode).toBe('laptop')
        expect(s.connected).toBe(true)
        const lanes = s.lanes as Record<string, Record<string, unknown>>
        expect(lanes.patch?.paused).toBe(true)
        expect(lanes.review?.paused).toBe(false)
        expect((s.recentJobs as Array<Record<string, unknown>>)[0]?.id).toBe('job-ctrl-paused')
      }

      // Resume patch lane over control socket -> next patch job succeeds.
      const resumed = await requestControl({ path: socketPath, command: 'resume', args: { lane: 'patch' } })
      expect(resumed?._tag).toBe('Ok')

      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-ctrl-resumed',
          trigger: 'repair',
          backend: 'auto',
          allowedOutputs: ['propose_patch'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-ctrl-resumed' && f.event.type === 'job.completed',
      ))
      const resumedCompleted = ws.sentFrames.find(
        (f): f is Extract<DaemonToRelayFrame, { _tag: 'DaemonEvent' }> =>
          f._tag === 'DaemonEvent' && f.jobId === 'job-ctrl-resumed' && f.event.type === 'job.completed',
      )!
      expect(resumedCompleted.event.type === 'job.completed' && resumedCompleted.event.status).toBe('succeeded')

      // Pause review lane via control socket.
      const pausedRes = await requestControl({ path: socketPath, command: 'pause', args: { lane: 'review' } })
      expect(pausedRes?._tag).toBe('Ok')
      const status2 = await requestControl({ path: socketPath, command: 'status', args: {} })
      expect(status2?._tag).toBe('Ok')
      if (status2?._tag === 'Ok') {
        const lanes = (status2.value as Record<string, unknown>).lanes as Record<string, Record<string, unknown>>
        expect(lanes.review?.paused).toBe(true)
        expect(lanes.patch?.paused).toBe(false)
        expect(lanes.patch?.todayCount).toBe(1)
      }
    }
    finally {
      await handle.stop('done')
      expect(existsSync(socketPath)).toBe(false)
      await rm(stateDir, { recursive: true, force: true })
    }
  })

  it('emits Docker guest skill paths (/pulld/agent-config/skills/...) in systemPrompt when sandboxBackend is docker', async () => {
    const hostRoot = await mkdtemp(join(tmpdir(), 'pulld-docker-skill-'))
    const skillDir = join(hostRoot, 'clarity')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: clarity\ndescription: Clear prose.\n---\n', 'utf8')

    let capturedSystemPrompt = ''
    const sockets: MockWebSocket[] = []
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async (ctx) => {
        capturedSystemPrompt = ctx.systemPrompt
        return ok({ sessionId: 's-docker-skill', finalText: 'ok', proposals: [] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }

    const handle = startPulldDaemon({
      relayUrl: 'https://relay.example.com/',
      token: 'daemon-secret',
      daemonId: 'daemon-docker-skill',
      profile: {
        ...DEFAULT_DAEMON_PROFILE,
        skills: [skillDir],
      },
      drivers: [driver],
      sandboxBackend: 'docker',
      dockerImage: 'custom/pulld:v1',
      stateDir: join(hostRoot, 'state'),
      removeContainer: async () => true,
      createWebSocket: (url) => {
        const ws = new MockWebSocket(url)
        sockets.push(ws)
        return ws as unknown as WebSocket
      },
    })

    try {
      const ws = sockets[0]!
      ws.open()
      await waitFor(() => ws.sentFrames.some(f => f._tag === 'DaemonHello'))
      ws.receiveFromRelay({
        _tag: 'JobAssign',
        job: makeJob({
          id: 'job-docker-skill-1',
          trustTier: 'trusted',
          allowedOutputs: ['comment'],
          limits: { timeoutSec: 30, maxVerifyRounds: 0 },
        }),
      })
      await waitFor(() => ws.sentFrames.some(
        f => f._tag === 'DaemonEvent' && f.jobId === 'job-docker-skill-1' && f.event.type === 'job.completed',
      ))
      expect(capturedSystemPrompt).toContain('/pulld/agent-config/skills/clarity/SKILL.md')
      expect(capturedSystemPrompt).not.toContain('pulld-job-')
    }
    finally {
      await handle.stop('done')
      await rm(hostRoot, { recursive: true, force: true })
    }
  })
})
