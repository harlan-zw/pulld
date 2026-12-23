import type { AgentDriver } from '../src/drivers/types.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { TIME_RAN_OUT } from '../src/drivers/claude-code-review.ts'
import { runLocalReview } from '../src/local-review.ts'
import { markPartialReview } from '../src/partial-review.ts'
import { createProgressPrinter, reviewTimeLimit, trackReview } from '../src/review-progress.ts'

afterEach(() => vi.useRealTimers())

describe('how long a review may take', () => {
  it.each([
    ['an empty change', [], 5],
    ['a small change', [{ additions: 90, deletions: 10 }], 6],
    ['a change of 1,260 lines', [{ additions: 1000, deletions: 14 }, { additions: 246, deletions: 0 }], 18],
    ['a very large change', [{ additions: 90_000, deletions: 10_000 }], 30],
    ['a file whose size GitHub does not say', [{ additions: Number.NaN, deletions: 0 }], 5],
  ])('gives %s its own limit', (_name, files, minutes) => {
    expect(reviewTimeLimit(files)).toBe(minutes * 60)
  })
})

describe('what a person sees during a review', () => {
  const start = (onProgress: (line: string) => void) => trackReview({ provider: 'Claude Code', changedFiles: 4, limitSec: 420, onProgress })

  it('says what runs, how long it can take, and that it is still working', () => {
    vi.useFakeTimers()
    const lines: string[] = []
    const review = start(line => lines.push(line))
    expect(lines).toEqual(['Reviewing 4 changed files with Claude Code. This can take up to 7 minutes.'])

    vi.advanceTimersByTime(5000)
    expect(lines.at(-1)).toBe('Still reviewing: 5 s of up to 7 min.')
    review.onLook()
    vi.advanceTimersByTime(60_000)
    expect(lines.at(-1)).toBe('Still reviewing: 1 min 5 s of up to 7 min. Looked at the code 1 time.')
    review.onLook()
    vi.advanceTimersByTime(60_000)
    expect(lines.at(-1)).toBe('Still reviewing: 2 min 5 s of up to 7 min. Looked at the code 2 times.')

    review.stop()
    const count = lines.length
    vi.advanceTimersByTime(600_000)
    expect(lines).toHaveLength(count)
  })

  it('keeps one line on a terminal, and removes it before the result', () => {
    const written: string[] = []
    const printer = createProgressPrinter(text => written.push(text), { isTerminal: true })
    printer.print('one')
    printer.print('two')
    printer.clear()
    expect(written).toEqual(['\r\u001B[2Kone', '\r\u001B[2Ktwo', '\r\u001B[2K'])
  })

  it('never writes a line that wraps, because only its last row could be replaced', () => {
    const written: string[] = []
    createProgressPrinter(text => written.push(text), { isTerminal: true, columns: 12 }).print('Still reviewing: 5 s')
    expect(written).toEqual(['\r\u001B[2KStill revi…'])
    // Some terminals do not know their width.
    createProgressPrinter(text => written.push(text), { isTerminal: true, columns: 0 }).print('Still reviewing: 5 s')
    expect(written.at(-1)).toBe('\r\u001B[2KStill reviewing: 5 s')
  })

  it('writes one line a minute to a log', () => {
    vi.useFakeTimers()
    const written: string[] = []
    const printer = createProgressPrinter(text => written.push(text), { isTerminal: false })
    printer.print('start')
    for (let second = 5; second <= 180; second += 5) {
      vi.advanceTimersByTime(5000)
      printer.print(`${second} s`)
    }
    printer.clear()
    expect(written).toEqual(['start\n', '60 s\n', '120 s\n', '180 s\n'])
  })
})

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

/** A checkout with 250 changed lines in a login file, which also asks for the extra security turn. */
async function checkout() {
  const cwd = await mkdtemp(join(tmpdir(), 'pulld-progress-'))
  dirs.push(cwd)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  await mkdir(join(cwd, 'src/auth'), { recursive: true })
  await writeFile(join(cwd, 'src/auth/session.ts'), 'export const minutes = 5\n')
  await writeFile(join(cwd, '.pulld.yaml'), 'reviewers: [correctness, security]\n')
  git('add', '-A')
  git('commit', '-qm', 'init')
  await writeFile(join(cwd, 'src/auth/session.ts'), Array.from({ length: 249 }, (_, line) => `export const m${line} = ${line}\n`).join(''))
  return { cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd } }
}

const finding: ReviewFindingProposal = { summary: 'The session never ends.', proof: 'Nothing clears it.', severity: 'high', confidence: 60, path: 'src/auth/session.ts', line: 1 }

type Review = Extract<SafeOutputProposal, { type: 'post_review' }>
const answer: Review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [] }

function reviewer(review: Review | string) {
  const limits: number[] = []
  const driver: AgentDriver = {
    id: 'claude',
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
    run: async ({ job, onEvent }) => {
      limits.push(job.limits.timeoutSec)
      onEvent({ type: 'agent.log', stream: 'tool', summary: 'Read: /w/src/auth/session.ts' })
      return typeof review === 'string'
        ? { _tag: 'Err', error: { _tag: 'Transient', message: review } }
        : { _tag: 'Ok', value: { finalText: '', proposals: [review] } }
    },
    resume: async () => ({ _tag: 'Err', error: { _tag: 'Permanent', message: 'unused' } }),
  }
  return { driver, limits }
}

describe('a long review', () => {
  it('gets its time by size, and says what each turn does', async () => {
    const { driver, limits } = reviewer(answer)
    const lines: string[] = []
    await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver], onProgress: line => lines.push(line) })
    expect(limits).toEqual([480, 480])
    expect(lines).toEqual([
      'Reviewing 1 changed file with Claude Code. This can take up to 8 minutes.',
      'Looking once more for security problems. This can take up to 8 more minutes.',
    ])
  })

  it('shows what it found when time runs out, starts no other turn, and exits with 1', async () => {
    const { driver, limits } = reviewer(markPartialReview({ ...answer, findings: [finding] }, TIME_RAN_OUT))
    const { cwd, env } = await checkout()
    const out: string[] = []
    const errors: string[] = []
    const code = await runCli(['review', '--base', 'main'], { cwd, env, drivers: [driver], stdout: text => out.push(text), stderr: text => errors.push(text), platform: 'linux', probeSandbox: () => true })
    expect(code).toBe(1)
    expect(limits).toHaveLength(1)
    expect(out.join('')).toContain(`Partial review. ${TIME_RAN_OUT}`)
    expect(out.join('')).toContain('The session never ends')
    expect(errors.join('')).toContain('Reviewing 1 changed file with Claude Code.')
  })

  it('says how far it got when it found nothing in time', async () => {
    const { driver } = reviewer('Claude turn timed out.')
    const review = await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(review).toMatchObject({ _tag: 'Err', error: { outOfTime: true, message: 'Time ran out after 8 minutes, before Claude Code listed any problem. It looked at the code 1 time. Run the review again, or review a smaller change.' } })
  })

  it.each(['Claude turn timed out. Its notes so far:', 'Claude Code gave an answer that Pulldemon could not read:'])('never prints a key from the text after "%s"', async (cause) => {
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`
    const { driver } = reviewer(`${cause}\n\nsrc/a.ts holds ${key}.`)
    const review = await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('src/a.ts holds') } })
    expect(JSON.stringify(review)).not.toContain(key)
  })

  it('says nothing more after the person stops it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const stop = new AbortController()
    const lines: string[] = []
    const { driver } = reviewer(answer)
    const run: AgentDriver['run'] = async (ctx) => {
      stop.abort()
      vi.advanceTimersByTime(30_000)
      return driver.run(ctx)
    }
    await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, signal: stop.signal, drivers: [{ ...driver, run }], onProgress: line => lines.push(line) })
    expect(lines).toHaveLength(1)
  })

  it('keeps --json free of progress', async () => {
    const { driver } = reviewer(answer)
    const errors: string[] = []
    await runCli(['review', '--base', 'main', '--json'], { ...await checkout(), drivers: [driver], stdout: () => {}, stderr: text => errors.push(text), platform: 'linux', probeSandbox: () => true })
    expect(errors.join('')).not.toContain('Reviewing')
  })
})
