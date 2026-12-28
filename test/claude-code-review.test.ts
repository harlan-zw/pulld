import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import type { SafeOutputProposal } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { readFinishedReview } from '../src/drivers/claude-code-review.ts'
import { createClaudeDriver } from '../src/drivers/index.ts'
import { runReviewTurn } from '../src/drivers/review.ts'
import { formatLocalReviewTerminalOutput, runLocalReview } from '../src/local-review.ts'
import { isPartialReview, takePartialMark } from '../src/partial-review.ts'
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
const list = (...items: object[]) => `\`\`\`json\n${JSON.stringify(items, null, 2)}\n\`\`\``

/**
 * Acts as Claude Code 2.1.292 to 2.1.357 does. During its own review it prints only task and hook events.
 * The messages of its reviewer all arrive when the review ends, or when we ask it to stop.
 */
/** The reviewer opens the patch. The shape comes from the real program. */
function look(content: string, options: { path?: string, isError?: boolean } = {}): object[] {
  const about = { parent_tool_use_id: 'toolu_1' }
  return [
    { type: 'assistant', ...about, message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'look_1', name: 'Read', input: { file_path: options.path ?? '.pulld-diff.patch' } }] } },
    { type: 'user', ...about, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'look_1', content, ...(options.isError ? { is_error: true } : {}) }] } },
  ]
}
const PATCH_LINES = '1\tdiff --git a/src/a.ts b/src/a.ts\n2\t@@ -1 +1 @@'

function fakeClaude(events: object[], options: { hangs?: 'until asked to stop' | 'for ever', exitsWith?: number, reads?: object[] } = {}) {
  const calls: { args: string[], stdin: string, wasAskedToStop: boolean }[] = []
  const spawn = ((_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    const call = { args, stdin: '', wasAskedToStop: false }
    calls.push(call)
    const print = (...lines: object[]) => child.stdout.write(lines.map(line => `${JSON.stringify(line)}\n`).join(''))
    const isOwnReview = args.includes('--input-format')
    const messages = isOwnReview ? [...options.reads ?? look(PATCH_LINES), ...events] : events
    child.stdin.on('data', (chunk: Buffer) => {
      call.stdin += chunk.toString()
      if (!isOwnReview)
        return
      const message = JSON.parse(chunk.toString()) as { type: string, message?: { content: string }, request?: { subtype: string } }
      if (message.type === 'user') {
        call.stdin = message.message!.content
        print({ type: 'system', subtype: 'task_started' }, { type: 'system', subtype: 'hook_started', hook_event: 'PreToolUse', hook_name: 'PreToolUse:Read' })
        if (!options.hangs)
          print(...messages)
        if (options.exitsWith !== undefined)
          child.stdout.end(() => setImmediate(() => child.emit('close', options.exitsWith)))
      }
      else if (message.request?.subtype === 'interrupt') {
        call.wasAskedToStop = true
        if (options.hangs === 'until asked to stop')
          print(...messages, { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic]'], total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } })
      }
    })
    child.stdin.on('end', () => {
      if (!isOwnReview)
        print(...events)
      if (options.exitsWith === undefined)
        child.stdout.end(() => setImmediate(() => child.emit('close', 0)))
    })
    return child
  }) as unknown as NonNullable<Parameters<typeof createClaudeDriver>[0]>['spawn']
  return { calls, driver: createClaudeDriver({ spawn: spawn!, env: { PATH: '/usr/bin', HOME: '/home/ana' } }) }
}

function answer(nested: string | null, printed: string): object[] {
  const text = (value: string, parent: string | null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: value }] } })
  return [
    ...(nested === null ? [] : [text(nested, 'toolu_1')]),
    text(printed, null),
    { type: 'result', subtype: 'success', is_error: false, result: printed, total_cost_usd: 0.05, usage: { input_tokens: 10, output_tokens: 5 } },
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

const readFinished = (printed: string, lastReply: string, workspaceDir: string) => readFinishedReview(printed, { lastReply, hasReadPatch: true }, workspaceDir)?.findings

describe('reading the answer of Claude Code\'s own review', () => {
  it('keeps the problem, its trigger and its fix apart', () => {
    expect(readFinished('1 finding:', list(important), '/tmp/job/workspace')).toEqual([{
      summary: 'Anyone can be checked in.',
      proof: '`isRegistered` is async and nothing awaits it. Scan the code of a person who never registered.',
      fix: 'Await the call.',
      severity: 'high',
      confidence: 80,
      path: 'src/checkin.ts',
      line: 106,
    }])
  })

  it('shows small and older problems, but never lets them block', () => {
    const report = readFinished('2 findings (1 nit, 1 pre-existing):', list({ ...important, severity: 'nit' }, { ...important, severity: 'pre_existing' }), '/w')
    expect(report).toMatchObject([{ severity: 'medium', confidence: 60 }, { severity: 'medium', confidence: 60, scope: 'existing' }])
  })

  it('never files a new security problem under the small ones', () => {
    const report = readFinished('2 findings (1 nit, 1 pre-existing):', list({ ...important, severity: 'nit', category: 'security' }, { ...important, severity: 'pre_existing', category: 'security' }), '/w')
    expect(report).toMatchObject([{ severity: 'high', confidence: 80 }, { severity: 'medium', scope: 'existing' }])
  })

  it('makes a workspace path relative and cuts a very long title', () => {
    const [finding] = readFinished('1 finding:', list({ ...important, file: '/w/src/a.ts', summary: `${'word '.repeat(80)}end.` }), '/w') ?? []
    expect(finding!.path).toBe('src/a.ts')
    expect(finding!.summary.length).toBeLessThanOrEqual(200)
    expect(finding!.proof).toContain('word end.')
  })
})

/**
 * Claude Code can end a review in many ways, and calls most of them a success. A new version can add more.
 * So a review counts as finished only when it ended in a way from the first table.
 */
describe('how a review ends', () => {
  const said = (text: string, extra: object = {}, message: object = {}) => ({ type: 'assistant', parent_tool_use_id: 'toolu_1', ...extra, message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text }], ...message } })
  const success = { type: 'result', subtype: 'success', is_error: false }
  const CLEAN = 'Code review found no issues.'
  const read = async (events: object[], options?: Parameters<typeof fakeClaude>[1]) => {
    const result = await fakeClaude(events, options).driver.review!(context())
    const proposal = result._tag === 'Ok' && result.value.proposals[0]?.type === 'post_review' ? result.value.proposals[0] : undefined
    return { result, isFinished: proposal !== undefined && !isPartialReview(proposal.findings), findings: proposal ? takePartialMark(proposal).review.findings! : [], body: proposal?.body }
  }

  it.each([
    ['2.1.292, no problem', list(), list(), 0],
    ['2.1.311, no problem', list(), 'No findings.', 0],
    ['2.1.352 and later, no problem', list(), CLEAN, 0],
    ['2.1.292, no problem, in words too', `No findings.\n\n${list()}`, `No findings.\n\n${list()}`, 0],
    ['2.1.311, no problem, in words too', `No findings.\n\n${list()}`, 'No findings.\n\nNo findings.', 0],
    ['2.1.352 and later, no problem, in words too', `No findings.\n\n${list()}`, `No findings.\n\n${CLEAN}`, 0],
    // Three real reviews ended like this: claude-sonnet-5-6 on 2.1.357, with a change of code, of tests and of config.
    ['a real clean review, a list without a code fence', '[]', CLEAN, 0],
    ['a list in a fence with capitals', list(important).replace('json', 'JSON'), '1 finding:\n\n1. `src/checkin.ts:106`: Anyone can be checked in.\n\n   Failure scenario: Scan the code.', 1],
    ['2.1.292, one problem', list(important), list(important), 1],
    ['2.1.311 and later, one problem', list(important), '1 finding:\n\n1. `src/checkin.ts:106`: Anyone can be checked in.', 1],
    ['2.1.311 and later, two problems', list(important, { ...important, severity: 'nit' }), '2 findings (1 nit):\n\n1. `src/checkin.ts:106`: Anyone can be checked in.', 2],
    // 2.1.301 to 2.1.325 add these words for two or more problems.
    ['2.1.311, two problems, most severe first', list(important, { ...important, severity: 'nit' }), '2 findings, most severe first:\n\n1. `src/checkin.ts:106`: Anyone can be checked in.\n\n2. Nit `src/checkin.ts:106`: Anyone can be checked in.', 2],
  ])('knows the ending of %s', async (_name, reply, result, count) => {
    const { isFinished, findings } = await read([said('I read the change.'), said(reply), { ...success, result }])
    expect(isFinished).toBe(true)
    expect(findings).toHaveLength(count)
  })

  it('says so when Claude Code left small and older problems out', async () => {
    const { isFinished, findings, body } = await read([said(`${list()}\n\nNo important findings. Tell the user in those words.`), { ...success, result: 'No important findings.' }])
    expect({ isFinished, findings, body }).toEqual({ isFinished: true, findings: [], body: 'No important problems. Claude left out smaller ones.' })
  })

  it('knows the ending of a real review: Claude Code 2.1.357, claude-opus-5-6, a change that only renames a variable', async () => {
    const reply = '```json\n[]\n```\n\nNo important findings. Tell the user in those words.'
    const { isFinished, findings, body } = await read([said(reply), said(reply), { ...success, result: 'No important findings.' }])
    expect({ isFinished, findings, body }).toEqual({ isFinished: true, findings: [], body: 'No important problems. Claude left out smaller ones.' })
  })

  it('knows the ending of a real review: Claude Code 2.1.357, claude-sonnet-5-6, a change with two small remarks', async () => {
    const remark = (line: number, summary: string) => ({ file: 'src/tasks.ts', line, summary, failure_scenario: 'A caller expects a count.', severity: 'nit' })
    const reply = JSON.stringify([remark(18, 'The documentation for `hasOverdue` is wrong. Fix: change it.'), remark(20, '`hasOverdue` repeats the overdue rule. Fix: use `isOverdue`.')], null, 2)
    const result = '2 findings (2 nits):\n\n1. Nit `src/tasks.ts:18`: The documentation for `hasOverdue` is wrong. Fix: change it.\n\n   Failure scenario: A caller expects a count.\n\n2. Nit `src/tasks.ts:20`: `hasOverdue` repeats the overdue rule. Fix: use `isOverdue`.\n\n   Failure scenario: A caller expects a count.'
    const { isFinished, findings } = await read([said(reply), { ...success, result }])
    expect(isFinished).toBe(true)
    expect(findings.map(({ line, confidence }) => [line, confidence])).toEqual([[18, 60], [20, 60]])
  })

  describe('when only the last words are unknown', () => {
    const init = { type: 'system', subtype: 'init', claude_code_version: '2.1.357' }
    const reasonOf = ({ result }: Awaited<ReturnType<typeof read>>) => result._tag === 'Ok' && result.value.proposals[0]?.type === 'post_review' ? takePartialMark(result.value.proposals[0]).reason : undefined

    it('shows the result and the words of a real review: Claude Code 2.1.357, claude-sonnet-5-6, the same change', async () => {
      const words = 'The change renames `r` to `restSeconds` and adds a test, and I found no bug introduced by it.\n\nThe one finding is an older edge case in the function the change touches.'
      const older = { file: '/tmp/job/workspace/src/duration.ts', line: 4, summary: 'A negative duration prints as nonsense. Fix: clamp it to zero.', failure_scenario: 'formatDuration(-1000)', severity: 'pre_existing' }
      const review = await read([said(`${words}\n\n${list(older)}`), init, { ...success, result: `${words}\n\n1 finding:\n\n1. Pre-existing \`src/duration.ts:4\`: A negative duration prints as nonsense.\n\n   Failure scenario: formatDuration(-1000)` }])
      expect(review.isFinished).toBe(false)
      expect(review.findings).toMatchObject([{ path: 'src/duration.ts', line: 4, scope: 'existing' }])
      expect(review.body).toBe(words)
      expect(reasonOf(review)).toBe('Claude finished, but we could not confirm the result. This was Claude Code 2.1.357.')
    })

    it.each([
      ['words beside an empty list', `I read every file.\n\n${list()}`, `I read every file.\n\n${CLEAN}`, 'I read every file.'],
      ['a new line for a clean review', list(), 'All good.', 'All good.'],
      ['words, and small problems that Claude Code left out', `I could not read src/b.ts.\n\n${list()}\n\nNo important findings. Tell the user in those words.`, 'I could not read src/b.ts.\n\nNo important findings.', 'I could not read src/b.ts.\n\nNo important problems. Claude left out smaller ones.'],
      ['a new sentence about small problems', `${list()}\n\nOnly small remarks were left out.`, 'Only small remarks were left out.', 'Only small remarks were left out.'],
    ])('says so for %s', async (_name, reply, result, words) => {
      const review = await read([said(reply), init, { ...success, result }])
      expect(review).toMatchObject({ isFinished: false, findings: [], body: words })
      expect(reasonOf(review)).toBe('Claude finished, but we could not confirm the result. This was Claude Code 2.1.357.')
    })

    it.each<[string, object[]]>([
      ['the counts differ', [said(list()), { ...success, result: '2 findings:\n\n1. ...' }]],
      ['a problem in the list could not be read', [said(list(important, { file: 'a.ts' })), { ...success, result: '2 findings:\n\n1. ...' }]],
      ['there is no list', [said('I read every file.'), { ...success, result: 'I read every file.' }]],
      ['the second look failed', [said(list()), said(`Second look didn\'t finish. Showing first-pass findings.\n\n${list()}`), { ...success, result: CLEAN }]],
      ['the kind of result is new', [said(list()), { ...success, subtype: 'success_with_limits', result: CLEAN }]],
    ])('does not say so when %s', async (_name, events) => {
      expect(JSON.stringify((await read([...events.slice(0, -1), init, ...events.slice(-1)])).result)).not.toContain('Claude finished')
    })

    // The reviewer ended well, but Claude Code itself then had an error. It says so in the main turn only.
    it.each([
      ['with a mark', { error: 'server_error' }],
      ['without a mark', {}],
    ])('names an error that comes after the reviewer, %s', async (_name, mark) => {
      const text = 'API Error: 500 Internal server error.'
      const top = { type: 'assistant', parent_tool_use_id: null, ...mark, message: { model: '<synthetic>', content: [{ type: 'text', text }] } }
      const clean = await read([said(list()), init, top, { ...success, result: text }])
      expect(clean.result).toMatchObject({ _tag: 'Err', error: { _tag: 'Transient' } })
      const one = await read([said(list(important)), init, top, { ...success, result: text }])
      expect(one.isFinished).toBe(false)
      expect(one.findings).toHaveLength(1)
      expect(reasonOf(one)).toContain('Claude had error 500')
      const refused = await read([said(list()), init, { ...top, message: { ...top.message, content: [{ type: 'text', text: 'API Error: 400 Something is wrong.' }] } }, { ...success, result: 'API Error: 400 Something is wrong.' }])
      expect(refused.result).toMatchObject({ _tag: 'Err', error: { message: 'Claude Code stopped before it finished the review. It said:\n\nAPI Error: 400 Something is wrong.' } })
    })

    it('does not say so when Claude did not read the change', async () => {
      expect(JSON.stringify((await read([said(list()), { ...success, result: 'All good.' }], { reads: [] })).result)).not.toContain('Claude finished')
    })
  })

  // The first reply is an empty list each time. It must never decide the result.
  it.each<[string, object[], number?]>([
    ['the last reply names a problem in plain words', [said('There is one important problem: `a:1` is wrong.'), { ...success, result: 'There is one important problem: `a:1` is wrong.' }]],
    ['words stand before the last list', [said(`I could not read src/b.ts.\n\n${list()}`), { ...success, result: CLEAN }]],
    ['words stand after the last list', [said(`${list()}\n\nI could not read src/b.ts.`), { ...success, result: `${CLEAN}\n\nI could not read src/b.ts.` }]],
    ['a problem in words stands before "No issues"', [said(`Page 1 now skips the first items.\n\n${list()}`), { ...success, result: `Page 1 now skips the first items.\n\n${CLEAN}` }]],
    ['a problem in words stands after "No findings."', [said(`No findings.\n\n${list()}\n\nHowever, page 1 now skips the first items.`), { ...success, result: `No findings.\n\n${CLEAN}\n\nHowever, page 1 now skips the first items.` }]],
    ['Claude Code left problems out, but says that it found none', [said(`${list()}\n\nNo important findings. Tell the user in those words.`), { ...success, result: CLEAN }]],
    ['Claude Code adds a note below the problems', [said(list(important)), { ...success, result: '1 finding:\n\n1. `a:1`: Wrong.\n\nNOTE: 3 files were skipped.' }]],
    ['the last reply holds two lists', [said(`${list(important)}\n\n${list()}`), { ...success, result: CLEAN }]],
    ['the last list is cut off', [said('```json\n[{"file":"a.ts"'), { ...success, result: CLEAN }]],
    ['a problem in the list has no text', [said(list({ file: 'a.ts', severity: 'nit' })), { ...success, result: '1 finding:' }]],
    ['a problem has a severity that we do not know', [said(list({ ...important, severity: 'critical' })), { ...success, result: '1 finding:' }]],
    ['Claude Code counts more problems than the list', [said(list()), { ...success, result: '2 findings:' }]],
    ['Claude Code counts fewer problems than the list', [said(list(important, important)), { ...success, result: '1 finding:' }]],
    ['Claude Code prints a line that we have never seen', [said(list()), { ...success, result: 'All good.' }]],
    ['Claude Code adds something to its line', [said(list()), { ...success, result: `${CLEAN}\n\nNOTE: 3 files were skipped.` }]],
    ['Claude Code prints nothing', [said(list()), success]],
    ['the kind of result is new', [said(list()), { ...success, subtype: 'success_with_limits', result: CLEAN }]],
    ['the kind of result is missing', [said(list()), { type: 'result', is_error: false, result: CLEAN }]],
    ['the result is an error', [said(list()), { ...success, is_error: true, result: CLEAN }]],
    ['the reviewer never answered', [{ ...success, result: CLEAN }]],
    ['the last message holds a part that we do not know', [said('', {}, { content: [{ type: 'text', text: list() }, { type: 'handover' }] }), { ...success, result: CLEAN }]],
    ['the last message is only a thought', [said('', {}, { content: [{ type: 'thinking', thinking: 'One more file.' }] }), { ...success, result: CLEAN }]],
    ['the last message carries an error', [said(list(), { error: 'overloaded' }), { ...success, result: CLEAN }]],
    ['the last message is a new kind of notice', [said(list(), {}, { model: '<status>' }), { ...success, result: CLEAN }]],
    ['the program ends with an error code', [said(list()), { ...success, result: CLEAN }], 1],
    ['the program ends without a result', [said(list())], 0],
  ])('never counts as finished when %s', async (name, events, exitsWith) => {
    const first = name === 'the reviewer never answered' ? [] : [said(list())]
    const { isFinished } = await read([...first, ...events], exitsWith === undefined ? {} : { exitsWith })
    expect(isFinished).toBe(false)
  })

  // The shapes of the answers come from the real program.
  it.each<[string, object[]]>([
    ['it opened nothing', []],
    ['the path guard refused it', look('PreToolUse:Read hook error: [node guard.mjs]: Blocked path outside workspace: .pulld-diff.patch', { isError: true })],
    ['the patch could not be opened', look('File does not exist.', { isError: true })],
    ['an error repeats a line of the patch', look('diff --git a/src/a.ts b/src/a.ts\nThe file is too large to read.', { isError: true })],
    ['a refusal has a shape that we do not know', look('Blocked.')],
    ['it opened only other files', look('1\texport const a = 1', { path: 'src/a.ts' })],
  ])('never counts as finished without the change itself: %s', async (_name, reads) => {
    const { result, isFinished } = await read([said(list()), { ...success, result: CLEAN }], { reads })
    expect(isFinished).toBe(false)
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('did not read the change') } })
  })

  // Since 2.1.352, Claude Code looks a second time. When that fails, it repeats the first list in the name of the model.
  describe('when the second look fails', () => {
    const FAILED = 'Second look didn\'t finish. Showing first-pass findings.'
    const notice = (text: string, error: string) => [said(text, { error }, { model: '<synthetic>' })]
    const ways: [string, object[], string, object][] = [
      ['a usage limit', [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(Date.now() / 1000) + 3600 } }, ...notice('You\'ve hit your 5-hour limit · resets 8:08am (Australia/Melbourne)', 'rate_limit')], 'A usage limit was reached', { _tag: 'Capacity', limitConfirmed: true }],
      ['an ended login', notice('Failed to authenticate. API Error: 401 OAuth token has expired.', 'authentication_failed'), 'The Claude login ended', { _tag: 'Authorization' }],
      ['a server error', notice('API Error: 500 Internal server error. This is a server-side issue.', 'server_error'), 'Claude had error 500', { _tag: 'Transient' }],
      ['a change that is too long', notice('Prompt is too long', 'invalid_request'), 'The change was too long for Claude', { message: expect.stringContaining('Prompt is too long') }],
      ['an answer that was cut off', [said('Final list:\n\n```json\n[{"file":"a.ts"'), ...notice('API Error: Claude\'s response exceeded the 128000 output token maximum.', 'max_output_tokens')], 'The answer of Claude was cut off', { message: expect.stringContaining('128000 output token maximum') }],
      ['plain words', [said('I could not read the whole diff, so I did not finish this review.')], 'The review stopped', { message: expect.stringContaining('I could not read the whole diff') }],
      ['no reply', [], 'The review stopped', { message: 'Claude Code found no problem at first, but its second look at the change did not finish.' }],
    ]

    it.each(ways)('is not clean after %s', async (_name, second, _cause, error) => {
      const { result } = await read([said(`No findings.\n\n${list()}`), ...second, said(`${FAILED}\n\nNo findings.\n\n${list()}`), { ...success, result: `${FAILED}\n\nNo findings.\n\n${CLEAN}` }])
      expect(result).toMatchObject({ _tag: 'Err', error })
    })

    it('does not say that it found nothing when it left small problems out', async () => {
      const first = `${list()}\n\nNo important findings. Tell the user in those words.`
      const { result } = await read([said(first), said(`${FAILED}\n\n${first}`), { ...success, result: `${FAILED}\n\nNo important findings.` }])
      expect(result).toMatchObject({ _tag: 'Err', error: { message: 'Claude Code found no important problem at first, but its second look at the change did not finish.' } })
    })

    it.each(ways)('keeps the first list as it is after %s, and names the cause', async (_name, second, cause) => {
      const { isFinished, findings, result } = await read([said(list(important)), ...second, said(`${FAILED}\n\n${list(important)}`), { ...success, result: `${FAILED}\n\n1 finding:\n\n1. ...` }])
      expect(isFinished).toBe(false)
      expect(findings).toMatchObject([{ path: 'src/checkin.ts', severity: 'high', confidence: 80 }])
      expect(JSON.stringify(result)).toContain(`${cause} during Claude's second look, so other problems may be missing.`)
      expect(JSON.stringify(result)).not.toContain('Melbourne')
    })
  })

  it('redacts a problem first, and then shortens it', async () => {
    const summary = `The file holds -----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkq'.repeat(20)}\n-----END PRIVATE KEY----- in plain text.`
    const { findings } = await read([said(list({ ...important, summary })), { ...success, result: '1 finding:' }])
    expect(findings).toHaveLength(1)
    expect(JSON.stringify(findings)).not.toMatch(/MIIEvQ|BEGIN PRIVATE KEY/)
  })

  it('keeps the problems of the last list as they are when only the ending is new', async () => {
    const { isFinished, findings, body } = await read([said(`${list(important)}\n\nI could not read src/b.ts.`), { ...success, result: '1 finding:\n\n1. ...' }])
    expect(isFinished).toBe(false)
    expect(findings).toMatchObject([{ path: 'src/checkin.ts', severity: 'high', confidence: 80 }])
    expect(body).toBe('I could not read src/b.ts.')
  })

  it('keeps an earlier list as notes beside the last words', async () => {
    const { isFinished, findings, body } = await read([said(list(important)), said('I looked again, and `a:1` is wrong too.'), { ...success, result: 'I looked again, and `a:1` is wrong too.' }])
    expect(isFinished).toBe(false)
    expect(findings).toMatchObject([{ path: 'src/checkin.ts', confidence: 60 }])
    expect(body).toBe('I looked again, and `a:1` is wrong too.')
  })
})

describe('running Claude Code\'s own review', () => {
  it('gives it the patch as a file, with no shell and no prompt of ours', async () => {
    const { calls, driver } = fakeClaude(answer(list(important), '1 finding:'))
    const result = await runReviewTurn({ ...driver, run: driver.review! }, context(), 7, { freshContext: async () => ok(context()) })
    expect(result).toMatchObject({ _tag: 'Ok', value: { review: { prNumber: 7, findings: [{ summary: 'Anyone can be checked in.' }] }, usage: { costUsd: 0.05 } } })
    const { args, stdin } = calls[0]!
    expect(stdin).toMatch(/^\/code-review medium \.pulld-diff\.patch/)
    // Some models add a summary in their own words. Words must mean that a part of the change was not checked.
    expect(stdin).toMatch(/End with the JSON list alone\..*could not read or check/)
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
    const nested = (text: string) => ({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text }] } })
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
      expect(await runOutOfTime(...texts)).toEqual({ _tag: 'Err', error: { _tag: 'Transient', outOfTime: true, message: 'Claude turn timed out.', usage: expect.objectContaining({ costUsd: 0.05 }) } })
    })

    it('stops a Claude that does not answer', async () => {
      const { driver } = fakeClaude([], { hangs: 'for ever' })
      const short = context()
      short.job.limits.timeoutSec = 0.2
      expect(await driver.review!(short)).toEqual({ _tag: 'Err', error: { _tag: 'Transient', outOfTime: true, message: 'Claude turn timed out.' } })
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

    it('redacts its notes first, and then shortens them', async () => {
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
    const { driver } = fakeClaude([{ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }, ...answer(list(), 'No findings.')])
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
      ['API Error: 400 Something is wrong with this request.', 'Claude had error 400'],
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
      const look = { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/a.ts' } }] } }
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
    // Git's own cleanup after a commit still writes files while the test removes the folder.
    const git = (...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-c', 'maintenance.auto=false', ...args])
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
    expect(text).toMatch(/checkin\.ts:1\n[\s\S]*From its own review\./)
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
