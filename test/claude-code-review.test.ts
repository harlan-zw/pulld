import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { readCodeReview } from '../src/drivers/claude-code-review.ts'
import { createClaudeDriver } from '../src/drivers/index.ts'
import { runReviewTurn } from '../src/drivers/review.ts'
import { formatLocalReviewTerminalOutput, runLocalReview } from '../src/local-review.ts'
import { takePartialMark } from '../src/partial-review.ts'
import { isBlockingFinding } from '../src/presets/scoring.ts'
import { isListedFollowUpFinding } from '../src/review-format.ts'
import { ok } from '../src/types.ts'

type Review = Pick<Extract<SafeOutputProposal, { type: 'post_review' }>, 'event' | 'findings'>

const important = {
  file: 'src/checkin.ts',
  line: 106,
  summary: 'Anyone can be checked in. `isRegistered` is async and nothing awaits it. Fix: Await the call.',
  failure_scenario: 'Scan the code of a person who never registered.',
  severity: 'important',
}
const list = (...items: object[]) => `Findings:\n\n\`\`\`json\n${JSON.stringify(items, null, 2)}\n\`\`\``

/**
 * Acts as Claude Code 2.1.292 to 2.1.357 does. During its own review it prints only task and hook events.
 * The messages of its reviewer all arrive when the review ends, or when we ask it to stop.
 */
function fakeClaude(events: object[], options: { hangs?: 'until asked to stop' | 'for ever' } = {}) {
  const calls: { args: string[], stdin: string, wasAskedToStop: boolean }[] = []
  const spawn = ((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    const call = { args, stdin: '', wasAskedToStop: false }
    calls.push(call)
    const print = (...lines: object[]) => child.stdout.write(lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    const isOwnReview = args.includes('--input-format')
    child.stdin.on('data', (chunk: Buffer) => {
      call.stdin += chunk.toString()
      if (!isOwnReview)
        return
      const message = JSON.parse(chunk.toString()) as { type: string, message?: { content: string }, request?: { subtype: string } }
      if (message.type === 'user') {
        call.stdin = message.message!.content
        print({ type: 'system', subtype: 'task_started' }, { type: 'system', subtype: 'hook_started', hook_event: 'PreToolUse', hook_name: 'PreToolUse:Read' })
        if (!options.hangs)
          print(...events)
      }
      else if (message.request?.subtype === 'interrupt') {
        call.wasAskedToStop = true
        if (options.hangs === 'until asked to stop')
          print(...events, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic]'], total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } })
      }
    })
    child.stdin.on('end', () => {
      if (!isOwnReview)
        print(...events)
      child.stdout.end(() => setImmediate(() => child.emit('close', 0)))
    })
    return child
  }) as unknown as NonNullable<Parameters<typeof createClaudeDriver>[0]>['spawn']
  return { calls, driver: createClaudeDriver({ spawn: spawn!, env: { PATH: '/usr/bin', HOME: '/home/ana' } }) }
}

function answer(nested: string | null, printed: string): object[] {
  const text = (value: string, parent: string | null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'text', text: value }] } })
  return [
    ...(nested === null ? [] : [text(nested, 'toolu_1')]),
    text(printed, null),
    { type: 'result', is_error: false, result: printed, total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } },
  ]
}

function context(trustTier: 'trusted' | 'untrusted' = 'untrusted'): DriverRunContext {
  return {
    job: { id: 'job', repo: { owner: 'ana', name: 'app', headSha: 'a'.repeat(40), prNumber: 7 }, trigger: 'pr_review', trustTier, prompt: 'Our prompt', backend: 'claude', allowedOutputs: ['post_review'], limits: { timeoutSec: 60 } },
    trustTier,
    round: 1,
    systemPrompt: 'Our system prompt',
    userPrompt: 'Our prompt',
    sandbox: { workspaceDir: '/tmp/job/workspace', agentConfigDir: '/tmp/job/config', mcps: {} },
    signal: new AbortController().signal,
    onEvent: () => {},
  }
}

describe('reading the answer of Claude Code\'s own review', () => {
  it('keeps the problem, its trigger and its fix apart', () => {
    expect(readCodeReview('1 finding:', [list(important)], '/tmp/job/workspace')).toEqual({ _tag: 'Read', findings: [{
      summary: 'Anyone can be checked in.',
      proof: '`isRegistered` is async and nothing awaits it. Scan the code of a person who never registered.',
      fix: 'Await the call.',
      severity: 'high',
      confidence: 80,
      path: 'src/checkin.ts',
      line: 106,
    }] })
  })

  it('shows small and older problems, but never lets them block', () => {
    const report = readCodeReview('2 findings (1 nit, 1 pre-existing):', [list({ ...important, severity: 'nit' }, { ...important, severity: 'pre_existing' })], '/w')
    expect(report).toMatchObject({ findings: [{ severity: 'medium', confidence: 60 }, { severity: 'medium', confidence: 60, scope: 'existing' }] })
  })

  it('never files a new security problem under the small ones', () => {
    const report = readCodeReview('2 findings (1 nit, 1 pre-existing):', [list({ ...important, severity: 'nit', category: 'security' }, { ...important, severity: 'pre_existing', category: 'security' })], '/w')
    expect(report).toMatchObject({ findings: [{ severity: 'high', confidence: 80 }, { severity: 'medium', scope: 'existing' }] })
  })

  it('makes a workspace path relative and cuts a very long title', () => {
    const report = readCodeReview('1 finding:', [list({ ...important, file: '/w/src/a.ts', summary: `${'word '.repeat(80)}end.` })], '/w')
    const [finding] = report._tag === 'Read' ? report.findings : []
    expect(finding!.path).toBe('src/a.ts')
    expect(finding!.summary.length).toBeLessThanOrEqual(200)
    expect(finding!.proof).toContain('word end.')
  })

  it('reads the last list, because the reviewer may print a draft first', () => {
    expect(readCodeReview('No findings.', [list(important), list()], '/w')).toEqual({ _tag: 'Read', findings: [] })
  })

  it.each([
    ['there is no list', 'I can\'t complete this review.', []],
    ['the list is cut off', '1 finding:', ['```json\n[{"file":"a.ts"']],
    ['an item has no text', '1 finding:', [list({ file: 'a.ts', severity: 'nit' })]],
    ['the printed count is higher than the list', '3 findings (1 nit):', [list(important)]],
    ['an empty list stands beside printed findings', '2 findings:', [list()]],
  ])('never calls a change clean when %s', (_name, printed, nested) => {
    expect(readCodeReview(printed, nested, '/w')).toEqual({ _tag: 'Unreadable' })
  })
})

describe('running Claude Code\'s own review', () => {
  it('gives it the patch as a file, with no shell and no prompt of ours', async () => {
    const { calls, driver } = fakeClaude(answer(list(important), '1 finding:'))
    const result = await runReviewTurn({ ...driver, run: driver.review! }, context(), 7, { freshContext: async () => ok(context()) })
    expect(result).toMatchObject({ _tag: 'Ok', value: { review: { prNumber: 7, findings: [{ summary: 'Anyone can be checked in.' }] }, usage: { costUsd: 0.05 } } })
    const { args, stdin } = calls[0]!
    expect(stdin).toMatch(/^\/code-review medium \.pulld-diff\.patch/)
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args).toContain('--forward-subagent-text')
    expect(args[args.indexOf('--effort') + 1]).toBe('medium')
    expect(args).not.toContain('--disable-slash-commands')
    expect(args).not.toContain('--append-system-prompt')
  })

  it('leaves slash commands off for every other turn', async () => {
    const { calls, driver } = fakeClaude(answer(null, 'Hello'))
    await driver.run(context())
    expect(calls[0]!.args).toContain('--disable-slash-commands')
    expect(calls[0]!.args).not.toContain('--forward-subagent-text')
  })

  it('shows the answer when it cannot be read, and never as a clean review', async () => {
    const { driver } = fakeClaude(answer(null, 'I found a race in src/a.ts:4.'))
    const result = await driver.review!(context())
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Permanent', message: expect.stringContaining('I found a race in src/a.ts:4.'), usage: { costUsd: 0.05 } } })
  })

  describe('when time runs out', () => {
    const nested = (text: string) => ({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'text', text }] } })
    const runOutOfTime = async (...texts: string[]) => {
      const { calls, driver } = fakeClaude(texts.map(nested), { hangs: 'until asked to stop' })
      const short = context()
      short.job.limits.timeoutSec = 0.2
      const result = await driver.review!(short)
      expect(calls[0]!.wasAskedToStop).toBe(true)
      return result
    }
    const readPartial = (result: Awaited<ReturnType<typeof runOutOfTime>>) => {
      const proposal = result._tag === 'Ok' ? result.value.proposals[0] : undefined
      const { review, reason } = takePartialMark<Review>(proposal?.type === 'post_review' ? proposal : { event: 'COMMENT' })
      return { kept: review.findings ?? [], reason }
    }

    it('keeps the problems that the reviewer listed so far, as a partial review that never blocks', async () => {
      const result = await runOutOfTime('I read the change.', list(important, { ...important, file: 'src/b.ts', severity: 'nit' }))
      const { kept, reason } = readPartial(result)
      expect(kept.map(finding => [finding.path, finding.summary])).toEqual([['src/checkin.ts', 'Anyone can be checked in.'], ['src/b.ts', 'Anyone can be checked in.']])
      expect(kept.some(isBlockingFinding)).toBe(false)
      expect(kept.every(isListedFollowUpFinding)).toBe(true)
      expect(result).toMatchObject({ value: { usage: { costUsd: 0.05 } } })
      expect(reason).toBe('Time ran out while Claude was still checking these problems, so some may be wrong and others may be missing.')
    })

    it('uses the last list that it can read', async () => {
      const result = await runOutOfTime(list(important), list(important, { ...important, file: 'src/c.ts' }), '```json\n[{"file": "src/d')
      expect(readPartial(result).kept.map(finding => finding.path)).toEqual(['src/checkin.ts', 'src/c.ts'])
    })

    it.each([
      ['it said nothing', []],
      ['its draft was empty', [list()]],
    ])('is never a review when %s', async (_name, texts) => {
      expect(await runOutOfTime(...texts)).toEqual({ _tag: 'Err', error: { _tag: 'Transient', message: 'Claude turn timed out.', usage: expect.objectContaining({ costUsd: 0.05 }) } })
    })

    it('stops a Claude that does not answer', async () => {
      const { driver } = fakeClaude([], { hangs: 'for ever' })
      const short = context()
      short.job.limits.timeoutSec = 0.2
      expect(await driver.review!(short)).toEqual({ _tag: 'Err', error: { _tag: 'Transient', message: 'Claude turn timed out.' } })
    }, 10_000)

    it('stops at once when the person stops it, also while it waits for the answer', async () => {
      const { driver } = fakeClaude([], { hangs: 'for ever' })
      const stop = new AbortController()
      const short = { ...context(), signal: stop.signal }
      short.job.limits.timeoutSec = 0.1
      setTimeout(() => stop.abort(), 1200)
      const startedAt = Date.now()
      expect(await driver.review!(short)).toEqual({ _tag: 'Err', error: { _tag: 'Permanent', message: 'Claude turn was cancelled.' } })
      expect(Date.now() - startedAt).toBeLessThan(4000)
    }, 10_000)

    it('never cuts a key in half, because the rest would still show', async () => {
      const key = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`
      const result = await runOutOfTime(`${'word '.repeat(1595)}${key}`)
      expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.not.stringMatching(/ghp_[a-z0-9]/i) } })
    })

    it('shows its notes when they are not a list', async () => {
      expect(await runOutOfTime('src/a.ts drops the last row.')).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient', message: 'Claude turn timed out. Its notes so far:\n\nsrc/a.ts drops the last row.' } })
    })
  })

  it('reports each look at the code while it works, and once only', async () => {
    const seen: string[] = []
    const { driver } = fakeClaude([{ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }, ...answer(list(), 'No findings.')])
    await driver.review!({ ...context(), onEvent: event => event.type === 'agent.log' && event.stream === 'tool' && seen.push(event.summary) })
    expect(seen).toEqual(['Read'])
  })

  describe('when no reviewer wrote anything, so the text comes from Claude Code itself', () => {
    // The real program sends its own notice twice: as if the reviewer had written it, and as the answer.
    const says = (text: string, ...before: object[]) => {
      const notice = (parent: string | null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
      return fakeClaude([...before, notice('forked-command-code-review'), notice(null), ...answer(null, text).slice(-1)]).driver.review!(context())
    }
    const resetsAt = Math.floor(Date.now() / 1000) + 3600
    const rejected = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } }

    it('knows a reached plan limit and when it ends', async () => {
      expect(await says('You\'ve hit your 5-hour limit · resets 6am (Australia/Melbourne)', rejected))
        .toMatchObject({ _tag: 'Err', error: { _tag: 'Capacity', limitConfirmed: true, retryAt: new Date(resetsAt * 1000).toISOString() } })
    })

    it('does not confirm a limit that Anthropic never reported', async () => {
      const result = await says('You\'ve hit your 5-hour limit')
      expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Capacity' } })
      expect(result).not.toMatchObject({ error: { limitConfirmed: true } })
    })

    it('says how to sign in again when the login ended', async () => {
      expect(await says('Failed to authenticate: OAuth session expired and could not be refreshed'))
        .toMatchObject({ _tag: 'Err', error: { _tag: 'Authorization', message: expect.stringContaining('claude auth login') } })
    })
  })

  describe('when Claude Code stops after a first list', () => {
    // Taken from the real program: the review still ends as a success, and the notice stands last.
    const stopsAfter = (first: string, text: string) => {
      const error = text.includes('limit') ? 'rate_limit' : text.includes('401') ? 'authentication_failed' : 'invalid_request'
      const notice = (parent: string | null) => ({ type: 'assistant', parent_tool_use_id: parent, error, message: { model: '<synthetic>', content: [{ type: 'text', text }] } })
      const limit = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } }
      return fakeClaude([...answer(first, '').slice(0, 1), ...(text.includes('limit') ? [limit] : []), notice('forked-command-code-review'), notice(null), ...answer(null, text).slice(-1)]).driver.review!(context())
    }

    it.each([
      ['You\'ve hit your 5-hour limit · resets 7:35am (Australia/Melbourne)', { _tag: 'Capacity', limitConfirmed: true }],
      ['Failed to authenticate. API Error: 401 OAuth token has expired.', { _tag: 'Authorization' }],
      ['API Error: 400 Something is wrong with this request.', { message: 'Claude Code stopped before it finished the review. It said:\n\nAPI Error: 400 Something is wrong with this request.' }],
    ])('never calls the change clean because the first list was empty: %s', async (text, error) => {
      expect(await stopsAfter(list(), text)).toMatchObject({ _tag: 'Err', error })
    })

    // The reason can be posted on a pull request. Claude's own words hold the person's time zone, so they stay out.
    it.each([
      ['You\'ve hit your 5-hour limit · resets 7:35am (Australia/Melbourne)', 'A usage limit was reached'],
      ['Failed to authenticate. API Error: 401 OAuth token has expired.', 'The Claude login ended'],
      ['API Error: 400 Something is wrong with this request.', 'The review stopped'],
    ])('shows the first list as a partial review, and says why it stopped: %s', async (text, cause) => {
      const result = await stopsAfter(list(important), text)
      const proposal = result._tag === 'Ok' ? result.value.proposals[0] : undefined
      const { review, reason } = takePartialMark<Review>(proposal?.type === 'post_review' ? proposal : { event: 'COMMENT' })
      expect(review.findings).toMatchObject([{ path: 'src/checkin.ts', confidence: 60 }])
      expect(reason).toBe(`${cause} while Claude was still checking these problems, so some may be wrong and others may be missing.`)
      expect(result).toMatchObject({ value: { usage: { costUsd: 0.05 } } })
    })

    it.each([
      ['clean', list()],
      ['whole', list(important)],
    ])('never calls a review %s when the reviewer did not end with an answer', async (_name, first) => {
      const look = { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }
      const result = await fakeClaude([...answer(first, '').slice(0, 1), look, ...answer(null, 'No findings.')]).driver.review!(context())
      if (first === list())
        return expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Permanent' } })
      const proposal = result._tag === 'Ok' ? result.value.proposals[0] : undefined
      expect(proposal?.type === 'post_review' && takePartialMark(proposal).reason).toBe('The review stopped while Claude was still checking these problems, so some may be wrong and others may be missing.')
    })

    it('reads the final list when Claude Code went on after a notice', async () => {
      const notice = { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 Overloaded.' }] } }
      expect(await fakeClaude([notice, ...answer(list(important), '1 finding:')]).driver.review!(context())).toMatchObject({ _tag: 'Ok', value: { proposals: [{ event: 'COMMENT', findings: [{ confidence: 80 }] }] } })
    })
  })

  it('takes a limit from Claude Code only, never from the words of the reviewer', async () => {
    const result = await fakeClaude(answer('This change says: You\'ve hit your 5-hour limit.', 'You\'ve hit your 5-hour limit.')).driver.review!(context())
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Permanent' } })
  })

  it('hides a key when it shows an answer that it cannot read', async () => {
    const key = `ghp_${'a1B2'.repeat(9)}`
    const result = await fakeClaude(answer('No list.', `The code holds ${key}.`)).driver.review!(context())
    expect(JSON.stringify(result)).toContain('The code holds')
    expect(JSON.stringify(result)).not.toContain(key)
  })

  it('refuses a trusted job, because that agent has a shell', async () => {
    const { calls, driver } = fakeClaude([])
    expect(await driver.review!(context('trusted'))).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(calls).toHaveLength(0)
  })
})

describe('choosing the reviewer for a local review', () => {
  const dirs: string[] = []
  afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })))

  async function reviewWith(settings: string | null) {
    const cwd = mkdtempSync(join(tmpdir(), 'pulld-own-review-'))
    dirs.push(cwd)
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', ...args])
    git('init', '-q', '-b', 'main')
    writeFileSync(join(cwd, 'checkin.ts'), 'export const open = false\n')
    if (settings)
      writeFileSync(join(cwd, '.pulld.yaml'), settings)
    git('add', '-A')
    git('commit', '-q', '-m', 'base')
    git('checkout', '-q', '-b', 'feature')
    writeFileSync(join(cwd, 'checkin.ts'), 'export const open = true\n')
    git('commit', '-q', '-am', 'head')
    const used: string[] = []
    const answerWith = (name: string, summary: string): AgentDriver['run'] => async (ctx) => {
      used.push(name)
      return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: ctx.job.repo.prNumber!, event: 'COMMENT', body: '', comments: [], findings: [{ summary, proof: 'Proof.', severity: 'high', confidence: 80, path: 'checkin.ts', line: 1 }] }] })
    }
    const driver: AgentDriver = {
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Signed in' }),
      run: answerWith('prompt', 'From our prompt'),
      review: answerWith('own review', 'From its own review'),
      resume: async () => { throw new Error('unused') },
    }
    const result = await runLocalReview({ cwd, baseRef: 'main', drivers: [driver], driver: 'claude', unsafeNoSandbox: true, profilePath: join(cwd, 'none.yaml'), env: { PATH: process.env.PATH, HOME: cwd } })
    if (result._tag === 'Err')
      throw new Error(result.error.message)
    return { used, result: result.value }
  }

  it('prefers the provider\'s own review and shows no made-up score', async () => {
    const { used, result } = await reviewWith(null)
    expect(used).toEqual(['own review'])
    expect(result).toMatchObject({ ownReview: true, findings: [{ summary: 'From its own review' }] })
    const text = formatLocalReviewTerminalOutput(result)
    expect(text).toContain('Reviewed with Claude Code\'s own /code-review.')
    expect(text).toContain('1. From its own review (checkin.ts:1)')
    expect(text).not.toMatch(/\d%/)
  })

  it.each([
    ['its own review instructions', 'reviewPrompt: Check token expiry.\n'],
    ['a required risk classification', 'classifierMode: enforce\n'],
  ])('uses our prompt when the repository has %s', async (_name, settings) => {
    const { used, result } = await reviewWith(settings)
    expect(used).toEqual(['prompt'])
    expect(result.ownReview).toBeUndefined()
  })
})
