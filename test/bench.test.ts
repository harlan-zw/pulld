import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { describe, expect, it, vi } from 'vitest'
import { READ_ONLY_COMMANDS, readClaudeOutput, readPulldemonOutput } from '../bench/lib/arms.ts'
import { cleanGit, loadCases, pickCase, removeAgentSettings } from '../bench/lib/cases.ts'
import { checkLine, indexPatch, parseWrittenReview } from '../bench/lib/findings.ts'
import { holdsLogin, loginFile } from '../bench/lib/sandbox.ts'
import { formatComparison } from '../bench/run.ts'
import { countLabels, mixFindings, parseLabels } from '../bench/score.ts'

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -40,3 +40,4 @@ function a() {
 const one = 1
-const two = 2
+const two = 3
+const three = 3
 return one
`
const claude = (...events: object[]) => events.map(event => JSON.stringify(event)).join('\n')
const pulldemon = (result: object, turns: object[] = [{ result: { _tag: 'Ok' } }], events: string[] = []) => JSON.stringify({ result, turns, events, log: [], terminal: null })
const finding = { summary: 'Breaks', proof: 'When empty.', fix: 'Check it.', severity: 'medium', confidence: 80, path: 'src/a.ts', line: 41 }

describe('bench: reading what a reviewer printed', () => {
  it('reads a numbered list, keeps its details together and marks minor items', () => {
    const findings = parseWrittenReview([
      '2 findings (1 nit):',
      '',
      '1. `src/a.ts:41`: The check is gone.',
      '',
      '   Failure scenario: An empty list crashes.',
      '',
      '2. Nit `src/b.ts:7`: The name is long.',
    ].join('\n'))
    expect(findings).toEqual([
      { path: 'src/a.ts', line: 41, minor: false, text: '`src/a.ts:41`: The check is gone. Failure scenario: An empty list crashes.' },
      { path: 'src/b.ts', line: 7, minor: true, text: 'Nit `src/b.ts:7`: The name is long.' },
    ])
  })

  it('reads a bold opening line with plain bullets as one finding', () => {
    const findings = parseWrittenReview([
      '## Bug',
      '',
      '**`src/a.ts:41-43`: Breaks in browsers.**',
      '- `src/b.ts` calls it as a method.',
      '- Fix: wrap it.',
      '',
      '## Minor',
      '',
      '- **`src/c.ts`:** loops for ever.',
    ].join('\n'))
    expect(findings.map(entry => [entry.path, entry.line])).toEqual([['src/a.ts', 41], ['src/c.ts', undefined]])
  })

  it('reads an absolute path as a path in the repository', () => {
    expect(parseWrittenReview('1. `/work/repo/src/a.ts:41`: Breaks.')).toMatchObject([{ path: 'src/a.ts', line: 41, text: '`src/a.ts:41`: Breaks.' }])
  })

  it('leaves out what the review found to be right, but not a problem about a missing check', () => {
    expect(parseWrittenReview('## ✅ Checked\n\n- `src/a.ts:41`: the lock is held.')).toEqual([])
    expect(parseWrittenReview('## Input is not checked\n\n- `src/a.ts:41`: any path is read.')).toMatchObject([{ line: 41 }])
  })

  it('says so when it cannot read a problem from the text', () => {
    const raw = claude({ type: 'result', is_error: false, result: 'There is a race in the scanner.', modelUsage: {} })
    expect(readClaudeOutput(raw)).toMatchObject({ status: 'unread', detail: expect.stringContaining('Could not read') })
  })

  it('counts only the Pulldemon findings that a person sees', () => {
    const parsed = readPulldemonOutput(pulldemon({ _tag: 'Ok', value: { findings: [finding, { ...finding, severity: 'low' }, { ...finding, confidence: 59 }], usage: { inputTokens: 5, outputTokens: 2, costUsd: 0.01 } } }))
    expect(parsed).toMatchObject({ status: 'finished', starts: 1, costUsd: 0.01, findings: [{ path: 'src/a.ts', line: 41, text: 'Breaks. When empty. Fix: Check it.' }] })
  })
})

describe('bench: a review that could not run', () => {
  it('fails when a command was refused and nothing was shown', () => {
    const refused = { type: 'result', is_error: false, result: 'I cannot complete this review.', modelUsage: {}, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'git diff' } }] }
    expect(readClaudeOutput(claude(refused))).toMatchObject({ status: 'failed', findings: [] })
    expect(readClaudeOutput(claude({ ...refused, result: '1. `src/a.ts:41`: Breaks.' }))).toMatchObject({ status: 'finished' })
  })
})

describe('bench: stopping at a plan limit', () => {
  const done = { type: 'result', is_error: false, result: '1. `src/a.ts:41`: Late.', modelUsage: {} }

  it('stops at a warning, before the limit is reached', () => {
    const raw = claude({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour' } }, done)
    expect(readClaudeOutput(raw)).toMatchObject({ status: 'limit', findings: [] })
  })

  it('goes on while the plan allows it', () => {
    const raw = claude({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } }, done)
    expect(readClaudeOutput(raw)).toMatchObject({ status: 'finished', findings: [{ line: 41 }] })
  })

  it('sees the same warning in a Pulldemon run', () => {
    const warning = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour' } })
    expect(readPulldemonOutput(pulldemon({ _tag: 'Ok', value: { findings: [finding] } }, undefined, [warning]))).toMatchObject({ status: 'limit', findings: [] })
  })

  it('reads a run that was cut off in the middle of a line', () => {
    expect(readClaudeOutput(`${claude({ type: 'system' })}\n{"type":"assis`)).toMatchObject({ status: 'failed' })
    expect(readPulldemonOutput('{"result":{"_tag":"O')).toMatchObject({ status: 'failed' })
  })

  it('stops when the first or the security turn of Pulldemon hits it', () => {
    const limit = { _tag: 'Err', error: { _tag: 'Capacity', message: 'Claude reached its usage limit.' } }
    expect(readPulldemonOutput(pulldemon(limit)).status).toBe('limit')
    expect(readPulldemonOutput(pulldemon({ _tag: 'Ok', value: { findings: [finding] } }, [{ result: { _tag: 'Ok' } }, { result: limit }])).status).toBe('limit')
  })
})

describe('bench: the login', () => {
  it('notices a token in the output', () => {
    const key = 'sk-test-'.padEnd(60, 'x')
    expect(holdsLogin(`the key is ${key}.`, { ANTHROPIC_API_KEY: key })).toBe(true)
    expect(holdsLogin('the key is hidden.', { ANTHROPIC_API_KEY: key })).toBe(false)
  })

  it('never allows a git command that can start another program', () => {
    expect(READ_ONLY_COMMANDS.join(' ')).not.toMatch(/grep|blame|difftool|Bash\(git:|Bash\(\*/)
  })

  it('uses an API key without opening a login file', () => {
    expect(loginFile({ ANTHROPIC_API_KEY: 'test', HOME: '/nonexistent' })).toBeUndefined()
  })

  it('says what to do when there is no login', () => {
    expect(() => loginFile({ HOME: '/nonexistent' })).toThrow('claude auth login')
  })
})

describe('bench: comparing', () => {
  const entry = pickCase(loadCases(), '0')
  const result = { arm: 'checkout' as const, model: 'claude-sonnet-5-5', effort: 'medium' as const, build: 'abc1234', status: 'finished' as const, starts: 1, ms: 8000, costUsd: 0.04, inputTokens: 1, outputTokens: 1, findings: [{ path: 'src/a.ts', line: 41, text: 'Breaks.', minor: false }] }

  it('tells a source line from a row of the patch', () => {
    const patch = indexPatch(PATCH)
    expect(checkLine({ path: 'src/a.ts', line: 42 }, patch)).toBe('changed')
    expect(checkLine({ path: 'src/a.ts', line: 40 }, patch)).toBe('beside a change')
    expect(checkLine({ path: 'src/a.ts', line: 9 }, patch)).toBe('patch row')
    expect(checkLine({ path: 'src/a.ts', line: 300 }, patch)).toBe('elsewhere')
  })

  it('shows a failed review as failed, with its reason', () => {
    const text = formatComparison(entry, [result, { ...result, arm: 'published', status: 'failed', detail: 'CLAUDE.md must be a regular file.', findings: [], costUsd: null }], PATCH)
    expect(text).toMatch(/^published +failed/m)
    expect(text).toContain('CLAUDE.md must be a regular file.')
    expect(text).toContain('It cannot rank the reviewers.')
  })

  it('hides the reviewer from the judge, then counts each known bug once', () => {
    const mixed = mixFindings([{ entry, result }, { entry, result: { ...result, arm: 'plain', findings: [...result.findings, { path: 'src/b.ts', text: 'Nit: Same cause.', minor: true }] } }])
    expect(JSON.stringify(mixed.map(({ id, text }) => ({ id, text })))).not.toMatch(/plain|checkout|nit/i)
    const labels = parseLabels(mixed.map(({ id }) => `${id} | HIT | 0.a`).join('\n'))
    const plain = countLabels(mixed, labels).find(row => row.arm === 'plain')!
    expect([plain.shown, plain.bugs.size]).toEqual([2, 1])
  })

  it('refuses labels that would give a wrong total', () => {
    const mixed = mixFindings([{ entry, result }])
    const label = (line: string) => () => countLabels(mixed, parseLabels(line))
    expect(() => countLabels(mixed, new Map())).toThrow('1 findings have no label')
    expect(label(`${mixed[0]!.id} | HIT | -`)).toThrow('needs a known bug')
    expect(label(`${mixed[0]!.id} | HIT | 3.a`)).toThrow('needs a known bug')
    expect(label(`${mixed[0]!.id} | HIT | 0.a\nF000000 | VALID | -`)).toThrow('fit no finding')
  })

  it('removes agent settings in every folder of a case, and nothing else', () => {
    const folder = mkdtempSync(join(tmpdir(), 'pulld-bench-'))
    try {
      for (const file of ['src/a.ts', 'pkg/.claude/skills/evil/SKILL.md', 'pkg/deep/.MCP.json', '.claude/settings.json', 'docs/claude.md']) {
        mkdirSync(dirname(join(folder, file)), { recursive: true })
        writeFileSync(join(folder, file), 'x')
      }
      removeAgentSettings(folder)
      expect(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name).sort()).toEqual(['a.ts', 'claude.md'])
    }
    finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('works on its own folder when the caller has set GIT_DIR', () => {
    const folder = mkdtempSync(join(tmpdir(), 'pulld-bench-'))
    vi.stubEnv('GIT_DIR', join(process.cwd(), '.git'))
    try {
      cleanGit(folder, 'init', '-q')
      expect(cleanGit(folder, 'rev-parse', '--absolute-git-dir').trim()).toBe(join(realpathSync(folder), '.git'))
    }
    finally {
      vi.unstubAllEnvs()
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('stays out of the npm package', () => {
    const { files } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { files: string[] }
    expect(files.some(name => name.startsWith('bench') || name === '.' || name === '*')).toBe(false)
  })
})
