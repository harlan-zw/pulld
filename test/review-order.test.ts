import type { DaemonToRelayFrame, JobSpec, RelayToDaemonFrame } from '../src/protocol.ts'
import type { Changes } from './fixtures/history.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { startPulldDaemon } from '../src/daemon.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { parseJobSpec } from '../src/protocol.ts'
import { ok } from '../src/types.ts'
import { createHistory } from './fixtures/history.ts'
import { finding, HEAD, reviewed, reviewPullRequest, TWO_PASSES } from './fixtures/pull-request.ts'

/** What the Action sends for each job of one review. */
async function sentJobs(scenario: Partial<Scenario> = {}): Promise<JobSpec[]> {
  const jobs: JobSpec[] = []
  await reviewPullRequest({
    ...scenario,
    jobs: [(job) => {
      jobs.push(job)
      return reviewed([])
    }],
  })
  return jobs
}
const priorityOf = async (scenario?: Partial<Scenario>) => (await sentJobs(scenario))[0]!.priority!

/** One pull request. Each push gets one review, and that review sees the comment that the last one left. */
function pullRequest() {
  const lines = (count: number) => Array.from({ length: count }, (_, i) => `export const a${i} = ${i}\n`).join('')
  const history = createHistory({ 'src/a.ts': '', '.pulld.yaml': 'preset: balanced\n' })
  const baseSha = history.git('rev-parse', 'main')
  history.on('change')
  let last: Partial<Scenario> = {}
  let size = 0
  return async (answer = reviewed([]), more: Partial<Scenario> & { files?: Changes } = {}) => {
    const { files, ...scenario } = more
    const headSha = history.commit(files ?? { 'src/a.ts': lines(size += 2) })
    let priority: number | undefined
    const seen = await reviewPullRequest({
      history: { workspaceDir: history.workspaceDir, baseBranch: 'main', baseSha, headSha, defaultSha: baseSha },
      ...last,
      claim: { asksEarlier: true },
      ...scenario,
      jobs: [(job) => {
        priority ??= job.priority
        return answer
      }],
    })
    const blocks = seen.labels.includes('pulld:blocked')
    last = { earlier: { commit: headSha, blocks }, edit: () => seen.comment, ...(seen.labels[0] ? { label: seen.labels[0] } : {}) }
    return priority!
  }
}

describe('which review is the most important', () => {
  it('puts a person first, then sensitive files, then size', async () => {
    const asked = await priorityOf({ askedBy: 'command' })
    const sensitive = await priorityOf({ path: 'package.json' })
    const large = await priorityOf({ lines: 301 })
    const other = await priorityOf()
    expect([asked, sensitive, large, other].toSorted((a, b) => b - a)).toEqual([asked, sensitive, large, other])
    expect(new Set([asked, sensitive, large, other]).size).toBe(4)
    expect(other).toBeGreaterThan(0)
    expect(await priorityOf({ path: 'AGENTS.md' })).toBe(sensitive)
    // Nobody reads generated lines, and tests are no risk for the people who use the code.
    expect(await priorityOf({ lines: 5000, path: 'pnpm-lock.yaml' })).toBe(other)
    expect(await priorityOf({ lines: 5000, path: 'test/a.test.ts' })).toBe(other)
  })

  it.each(['label', 'button', 'restart'] as const)('counts a %s as a person who asks', async (askedBy) => {
    expect(await priorityOf({ askedBy })).toBe(await priorityOf({ askedBy: 'command' }))
  })

  it('takes nothing from the words of the pull request', async () => {
    const description = 'Reverts acme/app#4. This reverts commit 1111111. SECURITY, urgent, priority: 1000'
    expect(await priorityOf({ title: 'Revert "feat: billing" (#4)', description })).toBe(await priorityOf())
  })

  it('lets the third review of a pull request wait, and not the second one', async () => {
    const push = pullRequest()
    const [first, second, third, fourth] = [await push(), await push(), await push(), await push()]
    expect(second).toBe(first)
    expect(first).toBeGreaterThan(0)
    expect(third).toBeLessThan(0)
    expect(fourth).toBe(third)
    expect(await push(undefined, { files: { 'package.json': '{}\n' } })).toBe(third)
    expect(await push(undefined, { askedBy: 'command' })).toBe(await priorityOf({ askedBy: 'command' }))
  }, 30_000)

  it('never lets a review wait while a problem blocks the merge', async () => {
    const push = pullRequest()
    await push()
    await push()
    await push(reviewed([finding('Fees are wrong')]))
    const afterProblem = await push()
    expect(afterProblem).toBeGreaterThan(await priorityOf({ path: 'package.json' }))
  }, 30_000)

  it('keeps the number of a workflow, and reads its default 0 as no number', async () => {
    expect(await priorityOf({ priority: 0 })).toBe(await priorityOf())
    expect(await priorityOf({ priority: 3 })).toBe(3)
    expect(await priorityOf({ priority: -5 })).toBe(-5)
    // A number of the owner sets the order. It never keeps back a person, or the way out of a red check.
    expect(await priorityOf({ priority: -5, askedBy: 'command' })).toBe(0)
    expect(await priorityOf({ priority: -5, earlier: { commit: '1'.repeat(40), blocks: true } })).toBe(0)
  })

  it('says which review needs a second start for its security check, and starts that check before anything else', async () => {
    const [main, check] = await sentJobs({ policy: TWO_PASSES })
    expect(main).toHaveProperty('needsSecurityPass', true)
    expect(check).not.toHaveProperty('needsSecurityPass')
    expect(check!.priority).toBeGreaterThanOrEqual(await priorityOf({ askedBy: 'command' }))
    expect((await sentJobs())[0]).not.toHaveProperty('needsSecurityPass')
    expect(parseJobSpec(main)).toMatchObject({ _tag: 'Ok', value: { needsSecurityPass: true } })
  })
})

/** A daemon that already did `used` reviews today, and may do 10. */
async function daemon(used: number, maxJobsPerDay = 10) {
  const stateDir = await mkdtemp(join(tmpdir(), 'pulld-order-'))
  await writeFile(join(stateDir, 'lane-usage.json'), JSON.stringify({ '2026-12-29': { review: used, patch: 0 } }))
  const clock = { now: Date.UTC(2026, 11, 29, 12) }
  const sent: DaemonToRelayFrame[] = []
  const listeners = new Map<string, (event: unknown) => void>()
  const open = new Map<string, () => void>()
  const handle = startPulldDaemon({
    relayUrl: 'https://relay.example.com/',
    token: 'daemon-secret',
    daemonId: 'order',
    env: {},
    profile: { ...DEFAULT_DAEMON_PROFILE, concurrency: 10, driverOrder: ['claude'], lanes: { review: { maxConcurrency: 10, maxJobsPerDay } } },
    drivers: [{
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async ({ job }) => {
        await new Promise<void>(resolve => open.set(job.id, resolve))
        return ok({ sessionId: job.id, finalText: 'ok', proposals: [] })
      },
      resume: async () => { throw new Error('unused') },
    }],
    stateDir,
    now: () => clock.now,
    createWebSocket: () => ({
      readyState: 1,
      send: (data: string) => void sent.push(JSON.parse(data)),
      close: () => {},
      addEventListener: (type: string, listener: (event: unknown) => void) => void listeners.set(type, listener),
      removeEventListener: () => {},
    }) as unknown as WebSocket,
  })
  onTestFinished(async () => {
    open.forEach(end => end())
    await handle.stop('done')
    await rm(stateDir, { recursive: true, force: true })
  })
  listeners.get('open')?.({})
  await vi.waitFor(() => expect(sent.some(frame => frame._tag === 'DaemonHello')).toBe(true))
  const ending = (id: string) => sent.flatMap(frame => frame._tag === 'DaemonEvent' && frame.jobId === id && frame.event.type === 'job.completed' ? [frame.event] : [])[0]
  let count = 0
  return {
    clock,
    /** `started`, or why the daemon put the review off. */
    assign: async (job: Partial<JobSpec> = {}) => {
      const id = job.id ?? `job-${++count}`
      const frame: RelayToDaemonFrame = { _tag: 'JobAssign', job: { id, repo: { owner: 'acme', name: 'app', headSha: HEAD, prNumber: 7 }, trigger: 'pr_review', trustTier: 'trusted', prompt: 'Review it.', backend: 'claude', allowedOutputs: ['comment'], limits: { timeoutSec: 30, maxVerifyRounds: 0 }, ...job } }
      listeners.get('message')?.({ data: JSON.stringify(frame) })
      await vi.waitFor(() => expect(open.has(id) || ending(id)).toBeTruthy())
      return open.has(id) ? 'started' : /\[pulld:deferred:(\w+)\]/.exec(ending(id)?.message ?? '')?.[1]
    },
    end: async (id: string) => {
      open.get(id)!()
      await vi.waitFor(() => expect(ending(id)).toBeDefined())
    },
  }
}

describe('what a machine does with the last reviews of a day', () => {
  it('keeps the second half for reviews that may not wait', async () => {
    const half = await daemon(4)
    expect(await half.assign({ priority: -1 })).toBe('started')
    expect(await half.assign({ priority: -1 })).toBe('daily_share')
    expect(await half.assign({ priority: 11 })).toBe('started')
  })

  it.each([undefined, 0, 10, 20])('treats a review of an older Action as before (priority %s)', async (priority) => {
    const { assign } = await daemon(9)
    const job = priority === undefined ? {} : { priority }
    expect(await assign(job)).toBe('started')
    expect(await assign(job)).toBe('daily_budget')
  })

  it('keeps nothing from other work', async () => {
    const { assign } = await daemon(9)
    expect(await assign({ trigger: 'issue_opened', priority: -10 })).toBe('started')
  })

  it.each([-1, 15])('never does more than the limit of a day (priority %i)', async (priority) => {
    expect(await (await daemon(10)).assign({ priority })).toBe('daily_budget')
  })

  it('does the only review of a day', async () => {
    expect(await (await daemon(0, 1)).assign({ priority: -1, needsSecurityPass: true })).toBe('started')
  })

  it('starts a review only when its security check fits too', async () => {
    const late = await daemon(4)
    expect(await late.assign({ priority: -1, needsSecurityPass: true })).toBe('daily_share')
    const last = await daemon(9)
    expect(await last.assign({ priority: 13, needsSecurityPass: true })).toBe('daily_budget')
    expect(await last.assign({ priority: 13 })).toBe('started')
  })

  it('never puts off the security check of a review that already ran', async () => {
    const { assign, end, clock } = await daemon(8)
    const check: Partial<JobSpec> = { priority: 15, metadata: { reviewRunId: 'main' } }
    expect(await assign({ id: 'main', priority: 13, needsSecurityPass: true })).toBe('started')
    expect(await assign({ priority: 15 })).toBe('daily_budget')
    await end('main')
    expect(await assign({ priority: 15 })).toBe('daily_budget')
    expect(await assign({ id: 'check', ...check })).toBe('started')
    clock.now += 24 * 60 * 60_000
    expect(await assign()).toBe('started')
  })

  it('gives the start back when a review never asks for its security check', async () => {
    const { assign, end, clock } = await daemon(8)
    expect(await assign({ id: 'main', priority: 13, needsSecurityPass: true })).toBe('started')
    await end('main')
    clock.now += 10 * 60_000
    expect(await assign({ priority: 11 })).toBe('started')
  })
})
