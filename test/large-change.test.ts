import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../src/cli.ts'

const UNPROVEN = 'We could not confirm that all of it was read.'

/** How the stand-in reads the patch. It prints each line as the real Claude Code does. */
const READS = {
  'all of it': `[[1, 1766], [1766, lines.length]]`,
  'all of it, printed by an older version': `[[1, lines.length]]`,
  'the first half': `[[1, Math.floor(lines.length / 2)]]`,
  'all of it, with one long line cut': `[[1, lines.length]]`,
  'only the end, after a refused look': `[[lines.length - 1, lines.length]]`,
  'nothing, it only searched': `[]`,
  'all of it, before the conversation got too long': `[[1, lines.length], 'summary']`,
  'all of it, once more after the conversation got too long': `[[1, 1766], 'summary', [1, lines.length]]`,
} as const
type Reads = keyof typeof READS

/** Stands in for Claude Code. It looks at the real patch in its working folder, and reports one problem. */
function standIn(reads: Reads): string {
  return `#!${process.execPath}
const args = process.argv.slice(2)
const print = event => console.log(JSON.stringify(event))
if (args.includes('--help')) console.log('--forward-subagent-text --include-hook-events')
else if (args.includes('auth')) console.log('{"loggedIn":true}')
else process.stdin.once('data', (input) => {
  if (String(input) === '/cost') process.exit(0)
  const isOwnReview = args.includes('--forward-subagent-text')
  const about = isOwnReview ? { parent_tool_use_id: 'toolu_1' } : {}
  const model = 'claude-sonnet-5-5'
  const look = (id, name, path, content, isError) => {
    print({ type: 'assistant', ...about, message: { model, content: [{ type: 'tool_use', id, name, input: name === 'Read' ? { file_path: process.cwd() + '/' + path } : { pattern: 'export' } }] } })
    print({ type: 'user', ...about, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...(isError ? { is_error: true } : {}) }] } })
  }
  const patch = require('node:fs').readFileSync('.pulld-diff.patch', 'utf8')
  const lines = patch.split('\\n')
  const mark = ${JSON.stringify(reads)}.includes('older version') ? '→' : '\\t'
  const cut = line => ${JSON.stringify(reads)}.includes('line cut') && line.includes('v700 ') ? line.slice(0, 9) + '... [truncated]' : line
  const numbered = lines.map((line, index) => String(index + 1).padStart(mark === '→' ? 6 : 0) + mark + cut(line))
  look('look_0', 'Grep', '', numbered.map((line, index) => '.pulld-diff.patch:' + line).join('\\n'))
  look('look_1', 'Read', 'src/big.ts', numbered.join('\\n'))
  look('look_2', 'Read', '.pulld-diff.patch', 'File content exceeds the limit. ' + numbered.join('\\n'), true)
  for (const [index, [first, last]] of ${READS[reads]}.entries()) {
    if (last === undefined || first === 's') print({ type: 'user', ...about, isSynthetic: true, message: { role: 'user', content: [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion.' }] } })
    else look('read_' + index, 'Read', '.pulld-diff.patch', numbered.slice(first - 1, last).join('\\n'))
  }
  const list = isOwnReview
    ? '\`\`\`json\\n' + JSON.stringify([{ file: 'src/big.ts', line: 1, summary: 'The sum is wrong. Fix: Add one.', failure_scenario: 'Add two numbers.', severity: 'nit' }]) + '\\n\`\`\`'
    : '\`\`\`pulld-proposals\\n' + JSON.stringify({ proposals: [{ type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [{ summary: 'The sum is wrong', proof: 'It adds nothing.', severity: 'medium', confidence: 80 }] }] }) + '\\n\`\`\`'
  // Its own review needs a look at the patch before it counts at all.
  if (isOwnReview && ${JSON.stringify(reads)}.startsWith('nothing')) look('look_3', 'Read', '.pulld-diff.patch', 'diff --git ')
  print({ type: 'assistant', ...about, message: { model, content: [{ type: 'text', text: list }] } })
  const result = isOwnReview ? '1 finding:\\n\\n1. \`src/big.ts:1\`: The sum is wrong. Fix: Add one.' : list
  print({ type: 'result', subtype: 'success', is_error: false, result })
})
`
}

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0))
    await rm(dir, { recursive: true, force: true })
})

/** Reviews a change of \`rows\` lines in one file, and a small second file, on a made-up Claude login. */
async function review(reads: Reads, { rows = 6000, policy = '' } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-large-'))
  dirs.push(home)
  const put = async (path: string, text: string, mode = 0o600) => {
    await mkdir(dirname(join(home, path)), { recursive: true })
    await writeFile(join(home, path), text, { mode })
  }
  await put('bin/claude', standIn(reads), 0o755)
  await put('.claude/.credentials.json', 'made up')
  await put('app/src/a.ts', 'export const a = 1\n')
  await put('app/.pulld.yaml', policy || 'preset: balanced\n')
  const cwd = join(home, 'app')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ana', '-c', 'user.email=ana@example.com', '-C', cwd, ...args], { stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-qm', 'init')
  await put('app/src/a.ts', 'export const a = 2\n')
  await put('app/src/big.ts', Array.from({ length: rows }, (_, row) => `export const v${row} = ${row}\r\n`).join(''))
  git('add', '.')
  const show = async (...flags: string[]) => {
    const out: string[] = []
    const errors: string[] = []
    await runCli(['review', '--base', 'main', '--driver', 'claude', '--unsafe-no-sandbox', ...flags], {
      cwd,
      env: { HOME: home, PATH: `${join(home, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin` },
      stdout: text => out.push(text),
      stderr: text => errors.push(text),
    })
    return { out: out.join(''), errors: errors.join('') }
  }
  return { ...await show(), json: JSON.parse((await show('--json')).out) as { warnings?: string[], riskFlag?: { label: string, reason: string }, findings: unknown[], renderedMarkdown: string } }
}

/** The terminal wraps its lines and prints no Markdown. */
const onOneLine = (text: string) => text.replaceAll(/\s+/g, ' ')

describe('a change over 120,000 characters', () => {
  it.each<[Reads, string]>([
    ['all of it', ''],
    ['all of it, printed by an older version', ''],
    ['all of it', 'reviewPrompt: Look for sums.\n'],
    ['all of it, once more after the conversation got too long', ''],
  ])('is complete when Claude read %s (%j)', async (reads, policy) => {
    const { out, errors, json } = await review(reads, { policy })
    for (const text of [out, errors, JSON.stringify(json)])
      expect(text).not.toMatch(/We could not confirm|part reviewed|Partial/)
    expect(out).toContain('The sum is wrong')
  })

  it.each<[Reads, string, string]>([
    ['the first half', '', ' Not read in full: `src/big.ts`.'],
    ['the first half', 'reviewPrompt: Look for sums.\n', ' Not read in full: `src/big.ts`.'],
    ['all of it, with one long line cut', '', ' Not read in full: `src/big.ts`.'],
    ['only the end, after a refused look', 'reviewPrompt: Look for sums.\n', ' Not read in full: `src/a.ts`, `src/big.ts`.'],
    ['nothing, it only searched', '', ''],
    ['all of it, before the conversation got too long', '', ''],
    ['all of it, before the conversation got too long', 'reviewPrompt: Look for sums.\n', ''],
  ])('is partial when Claude read %s (%j)', async (reads, policy, files) => {
    const { out, json } = await review(reads, { policy })
    expect(out).toMatch(/^Please read this large change yourself\. No blocking problems found, but some\nof it may not have been read\.\n/)
    expect(onOneLine(out)).toContain(`${UNPROVEN}${files}`.replaceAll('`', ''))
    expect(json.riskFlag).toEqual({ kind: 'review', label: 'not read in full', reason: `${UNPROVEN}${files}` })
    expect(json.renderedMarkdown).toContain(`${UNPROVEN}${files}`)
    // The problems that it found are all there.
    expect(out).toContain('The sum is wrong')
    expect(json.findings).toHaveLength(1)
  })

  it('changes nothing for a smaller one', async () => {
    const { out, errors } = await review('the first half', { rows: 3000 })
    expect(out + errors).not.toContain('We could not confirm')
  })
})
