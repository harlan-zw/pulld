import type { AgentDriver } from '../src/drivers/types.ts'
import type { ReviewFindingProposal, SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../src/cli.ts'
import { describeEarlyEnd, LEFT_OUT_SENTENCE } from '../src/drivers/claude-code-review.ts'
import { runLocalReview } from '../src/local-review.ts'
import { markPartialReview, UNCONFIRMED } from '../src/partial-review.ts'
import { createProgressPrinter, reviewTimeLimit, trackReview } from '../src/review-progress.ts'

afterEach(() => vi.useRealTimers())

describe('how long a review may take', () => {
  it.each([
    ['an empty change', 0, 5],
    ['a small change', 100, 6],
    ['a change of 1,260 lines', 1260, 18],
    ['a very large change', 100_000, 30],
  ])('gives %s its own limit', (_name, changedLines, minutes) => {
    expect(reviewTimeLimit(changedLines)).toBe(minutes * 60)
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

  it('writes one line a minute to a log, and each other line at once', () => {
    vi.useFakeTimers()
    const written: string[] = []
    const printer = createProgressPrinter(text => written.push(text), { isTerminal: false })
    printer.print('Renewing your Claude login.')
    printer.print('Reviewing 1 changed file.')
    for (let second = 5; second <= 180; second += 5) {
      vi.advanceTimersByTime(5000)
      printer.print(`Still reviewing: ${second} s`)
    }
    printer.clear()
    expect(written).toEqual(['Renewing your Claude login.\n', 'Reviewing 1 changed file.\n', 'Still reviewing: 60 s\n', 'Still reviewing: 120 s\n', 'Still reviewing: 180 s\n'])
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

const TIME_RAN_OUT = describeEarlyEnd('Time ran out')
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
        ? { _tag: 'Err', error: { _tag: 'Transient', message: review, ...(review.startsWith('Claude turn timed out.') ? { outOfTime: true } : {}) } }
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

  it('counts only the files that a reviewer reads', async () => {
    const { cwd, env } = await checkout()
    const rows = (count: number, width = 5) => Array.from({ length: count }, (_, line) => `v${line} = ${'x'.repeat(width)}\n`).join('')
    // A lock file is not worth the time. A file with keys, and one that is too long, never reach the reviewer.
    await writeFile(join(cwd, 'pnpm-lock.yaml'), rows(6000))
    await writeFile(join(cwd, '.env'), rows(900))
    await writeFile(join(cwd, 'src/big.ts'), rows(12_000, 60))
    execFileSync('git', ['-C', cwd, 'add', '-A'])
    const { driver, limits } = reviewer(answer)
    await runLocalReview({ cwd, env, baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(limits[0]).toBe(480)
  })

  it.each([
    [{ _tag: 'Capacity', message: 'Claude reached its usage limit.' }, 'A usage limit was reached'],
    [{ _tag: 'Authorization', message: 'Claude authentication failed.' }, 'The login ended'],
    [{ _tag: 'Transient', message: 'Claude turn timed out.', outOfTime: true }, 'Time ran out'],
    [{ _tag: 'Permanent', message: 'No proposal.' }, 'The answer was not complete'],
    [{ _tag: 'Transient', message: 'Claude could not complete the request. Retry the run.' }, 'Claude Code had an error'],
    [{ _tag: 'Permanent', message: 'API Error: 400 Something is wrong.' }, 'Claude Code had an error'],
  ] as const)('says on screen and in --json when the security turn failed: %j', async (error, cause) => {
    const { cwd, env } = await checkout()
    // This path always needs a person, which used to hide that the security turn failed.
    await mkdir(join(cwd, '.github/workflows'), { recursive: true })
    await writeFile(join(cwd, '.github/workflows/ci.yml'), 'on: push\n')
    execFileSync('git', ['-C', cwd, 'add', '-A'])
    const show = async (...flags: string[]) => {
      const { driver } = reviewer(answer)
      let turn = 0
      const out: string[] = []
      const run: AgentDriver['run'] = ctx => ++turn === 1 ? driver.run(ctx) : Promise.resolve({ _tag: 'Err', error })
      const code = await runCli(['review', '--base', 'main', '--preset', 'strict', ...flags], { cwd, env, drivers: [{ ...driver, run }], stdout: text => out.push(text), stderr: () => {}, platform: 'linux', probeSandbox: () => true })
      return { code, turn, out: out.join('') }
    }
    const sentence = `The security review did not finish. ${cause}.`
    expect(await show()).toMatchObject({ code: 1, turn: 2, out: expect.stringMatching(`^Please run the review again\\. A part of it is missing\\.\n\n${sentence}`) })
    const { partial, renderedMarkdown } = JSON.parse((await show('--json')).out) as { partial: unknown, renderedMarkdown: string }
    expect(partial).toMatchObject({ reason: sentence })
    expect(renderedMarkdown).toContain(sentence)
  })

  it('shows what it found when time runs out, starts no other turn, and exits with 1', async () => {
    const { driver, limits } = reviewer(markPartialReview({ ...answer, findings: [finding] }, TIME_RAN_OUT))
    const { cwd, env } = await checkout()
    const out: string[] = []
    const errors: string[] = []
    const code = await runCli(['review', '--base', 'main'], { cwd, env, drivers: [driver], stdout: text => out.push(text), stderr: text => errors.push(text), platform: 'linux', probeSandbox: () => true })
    expect(code).toBe(1)
    expect(limits).toHaveLength(1)
    expect(out.join('')).toMatch(/^Please run the review again\. A part of it is missing\.\n/)
    expect(out.join('').replaceAll(/\s+/g, ' ')).toContain(TIME_RAN_OUT)
    expect(out.join('')).toContain('The session never ends')
    expect(errors.join('')).toContain('Reviewing 1 changed file with Claude Code.')
  })

  it('names the version and the update when Claude finished with words that we do not know', async () => {
    const reason = `${UNCONFIRMED} This was Claude Code 2.1.357.`
    const { cwd, env } = await checkout()
    const show = async (vars: Record<string, string>, ...flags: string[]) => {
      const out: string[] = []
      const { driver } = reviewer(markPartialReview({ ...answer, body: 'I read every file.', findings: [finding] }, reason))
      const code = await runCli(['review', '--base', 'main', ...flags], { cwd, env: { ...env, ...vars }, drivers: [driver], stdout: text => out.push(text), stderr: () => {}, platform: 'linux', probeSandbox: () => true })
      return { code, out: out.join('') }
    }
    const { code, out } = await show({})
    expect(code).toBe(1)
    expect(out.replace(/(?<=Code)\n/, ' ')).toContain(`${reason}\nTo update Pulldemon, run:\n  npm install -g pulldemon@latest\n\nThe reviewer wrote: I read every file.`)
    // npx keeps no installed program, so there is nothing to update. The line must not start a new review either.
    expect((await show({ npm_command: 'exec' })).out).toContain('2.1.357.\nTo use the newest Pulldemon, write npx pulldemon@latest in place of npx\npulldemon.\n\nThe reviewer wrote: I read every file.')
    expect(out).toContain('The session never ends')
    expect(out).not.toMatch(/Partial review|This review is partial|Ready/)
    const result = JSON.parse((await show({}, '--json')).out) as { renderedMarkdown: string }
    expect(result).toMatchObject({ verdict: 'review', partial: { reason }, updateHint: 'To update Pulldemon, run: npm install -g pulldemon@latest' })
    expect(result.renderedMarkdown).toContain(`${reason}\n`)
    expect(result.renderedMarkdown).not.toMatch(/run the review again|update Pulldemon/i)
  })

  it('says one thing in the comment when Claude left small problems out', async () => {
    const out: string[] = []
    await runCli(['review', '--base', 'main', '--json'], { ...await checkout(), drivers: [reviewer({ ...answer, body: LEFT_OUT_SENTENCE }).driver], stdout: text => out.push(text), stderr: () => {}, platform: 'linux', probeSandbox: () => true })
    const { renderedMarkdown } = JSON.parse(out.join('')) as { renderedMarkdown: string }
    expect(renderedMarkdown).toMatch(/No important problems found\.\*\*[\s\S]*Claude left out smaller ones\./)
    expect(renderedMarkdown.match(/problems found|smaller ones/g)).toHaveLength(2)
  })

  it('says how far it got when it found nothing in time', async () => {
    const { driver } = reviewer('Claude turn timed out.')
    const review = await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(review).toMatchObject({ _tag: 'Err', error: { outOfTime: true, message: 'Time ran out after 8 minutes, before Claude Code listed any problem. It looked at the code 1 time.\n\nTry again, or review a smaller change:\n  npx pulldemon review --base main\n\nNo files changed.' } })
  })

  it.each(['Claude turn timed out. Its notes so far:', 'Claude Code gave an answer that Pulldemon could not read:'])('never prints a key from the text after "%s"', async (cause) => {
    const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`
    const { driver } = reviewer(`${cause}\n\nsrc/a.ts holds ${key}.`)
    const review = await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('src/a.ts holds') } })
    expect(JSON.stringify(review)).not.toContain(key)
  })

  it('does not take the words of the agent for a time limit', async () => {
    const words = 'Claude Code ended its review in a way that Pulldemon does not know. It said:\n\nThe test expects "Claude turn timed out." here.'
    const { driver } = reviewer(words)
    const review = await runLocalReview({ ...await checkout(), baseRef: 'main', bwrapAvailable: true, drivers: [driver] })
    expect(review).toMatchObject({ _tag: 'Err', error: { message: words } })
    expect(review).not.toMatchObject({ error: { outOfTime: true } })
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
