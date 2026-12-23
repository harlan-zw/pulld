import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  classifyFindingScope,
  detectRevertTarget,
  indexDiffLines,
  parseAddedDiffLines,
  resolveFindingLine,
} from '../src/finding-scope.ts'

const readLineFixture = (name: string) => readFileSync(new URL(`./fixtures/finding-lines/${name}`, import.meta.url), 'utf8')

describe('parseAddedDiffLines', () => {
  it('records added head line numbers across multiple files and hunks', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1111111..2222222 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,3 +1,5 @@',
      ' const a = 1',
      '-const oldLine = 2',
      '+const newLine2 = 2',
      '+const newLine3 = 3',
      ' const keep = 4',
      '+const newLine5 = 5',
      '@@ -20 +22,2 @@',
      '-const old20 = true',
      '+const new22 = true',
      '+const new23 = false',
      'diff --git a/src/b.ts b/src/b.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/b.ts',
      '@@ -0,0 +1,2 @@',
      '+export const created = 1',
      '+export const second = 2',
      '\\ No newline at end of file',
    ].join('\n')

    const parsed = parseAddedDiffLines(diff)
    expect([...parsed.keys()]).toEqual(['src/a.ts', 'src/b.ts'])
    expect([...parsed.get('src/a.ts')!]).toEqual([2, 3, 5, 22, 23])
    expect([...parsed.get('src/b.ts')!]).toEqual([1, 2])
  })

  it('handles deleted files, deletion-only touched files, quoted paths, CRLF, and +++ lines in hunks', () => {
    const diff = [
      'diff --git a/src/removed.ts b/src/removed.ts',
      'deleted file mode 100644',
      '--- a/src/removed.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-line1',
      '-line2',
      'diff --git a/src/trim.ts b/src/trim.ts',
      '--- a/src/trim.ts',
      '+++ b/src/trim.ts',
      '@@ -5,2 +5,1 @@',
      ' keep',
      '-removed',
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      '@@ -1,1 +1,3 @@',
      ' const x = 0',
      '+++x',
      '+++ b/not-a-header',
    ].join('\r\n')

    const parsed = parseAddedDiffLines(diff)
    expect(parsed.has('src/removed.ts')).toBe(false)
    expect(parsed.has('src/trim.ts')).toBe(true)
    expect(parsed.get('src/trim.ts')!.size).toBe(0)
    expect([...parsed.get('src/my file.ts')!]).toEqual([2, 3])
    expect(parseAddedDiffLines('').size).toBe(0)
  })
})

// Ten findings from real reviews. Seven of them cited the row of the patch file.
// The patches keep their rows and hunks. Only the lines that the findings name keep their text.
interface SavedFinding { patch: string, path: string, citedLine: number, sourceLine: number, sourceText: string, summary: string }
const savedFindings = JSON.parse(readLineFixture('findings.json')) as SavedFinding[]

describe('resolveFindingLine', () => {
  it.each(savedFindings)('points at the code it names: $path:$citedLine', ({ patch, path, citedLine, sourceLine, sourceText }) => {
    const diff = indexDiffLines(readLineFixture(patch))
    const line = resolveFindingLine({ path, line: citedLine }, [diff])
    expect(line).toBe(sourceLine)
    expect(diff.get(path)?.lines.find(entry => entry.newLine === line)?.text.trim()).toBe(sourceText)
    expect(resolveFindingLine({ path, line: citedLine, quote: sourceText }, [diff])).toBe(sourceLine)
  })

  // Rows 6 to 10 of this patch hold source lines 7 to 11. Row 14 holds source line 41.
  const repeated = indexDiffLines([
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -6,3 +6,8 @@',
    ' function first() {',
    '+  return null',
    '+  // seven more',
    '+  save(first)',
    '+  save(second)',
    '+  log(first)',
    ' }',
    ' ',
    '@@ -39,2 +41,2 @@',
    '+  return null',
    '-  return old',
    ' }',
    '',
  ].join('\n'))

  it.each([
    ['keeps a cited source line that holds the quote', { line: 7, quote: '  return null' }, 7],
    ['uses the quote when the cited row is also a source line', { line: 8, quote: 'save(first)' }, 9],
    ['separates two equal lines by the row that was cited', { line: 14, quote: 'return null' }, 41],
    ['separates two equal lines by the nearest number', { line: 38, quote: 'return null' }, 41],
    ['accepts a quote copied with its diff marker', { line: 8, quote: '+  save(first)' }, 9],
    ['accepts part of a line', { line: 1, quote: 'seven more' }, 8],
    ['keeps a cited line that holds a short quote', { line: 10, quote: 'save' }, 10],
    ['finds a line from the quote alone', { quote: 'log(first)' }, 11],
    ['drops a cited line that its own quote contradicts', { line: 7, quote: 'thisCodeDoesNotExist()' }, undefined],
    ['drops a cited patch row that its own quote contradicts', { line: 14, quote: 'thisCodeDoesNotExist()' }, undefined],
    ['drops a line that no source confirms', { line: 900 }, undefined],
    ['drops a quote that fits two lines when no number was cited', { quote: 'return null' }, undefined],
    ['reads a removed line on the old side', { line: 15, side: 'LEFT' as const }, 39],
  ])('%s', (_name, finding, expected) => {
    expect(resolveFindingLine({ path: 'src/a.ts', ...finding }, [repeated])).toBe(expected)
  })

  it('uses the head file for lines outside the change', () => {
    const headFile = Array.from({ length: 60 }, (_, i) => i === 29 ? 'export const limit = 5' : `line ${i + 1}`).join('\n')
    expect(resolveFindingLine({ path: 'src/a.ts', line: 30 }, [repeated], headFile)).toBe(30)
    expect(resolveFindingLine({ path: 'src/a.ts', line: 14, quote: 'export const limit = 5' }, [repeated], headFile)).toBe(30)
    expect(resolveFindingLine({ path: 'src/other.ts', line: 30 }, [repeated], headFile)).toBe(30)
    expect(resolveFindingLine({ path: 'src/other.ts', line: 61 }, [repeated], headFile)).toBeUndefined()
  })
})

// Git writes a link that becomes a file as a deleted file and then a new file.
it('keeps the added lines of a file that replaced a link', () => {
  const diff = [
    'diff --git a/CLAUDE.md b/CLAUDE.md',
    'deleted file mode 120000',
    '--- a/CLAUDE.md',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-AGENTS.md',
    '\\ No newline at end of file',
    'diff --git a/CLAUDE.md b/CLAUDE.md',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/CLAUDE.md',
    '@@ -0,0 +1,3 @@',
    '+one',
    '+two',
    '+three',
    '',
  ].join('\n')
  expect([...parseAddedDiffLines(diff).get('CLAUDE.md') ?? []]).toEqual([1, 2, 3])
  expect(resolveFindingLine({ path: 'CLAUDE.md', line: 14 }, [indexDiffLines(diff)])).toBe(2)
})

describe('classifyFindingScope', () => {
  const addedLines = parseAddedDiffLines([
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -10,2 +10,3 @@',
    ' const before = 1',
    '+const added = 2',
    ' const after = 3',
    'diff --git a/src/deletions-only.ts b/src/deletions-only.ts',
    '--- a/src/deletions-only.ts',
    '+++ b/src/deletions-only.ts',
    '@@ -1,2 +1,1 @@',
    ' keep',
    '-gone',
  ].join('\n'))

  it('classifies LEFT findings as change regardless of added line lookup', () => {
    expect(classifyFindingScope({ path: 'src/app.ts', line: 99, side: 'LEFT' }, addedLines)).toBe('change')
    expect(classifyFindingScope({ side: 'LEFT' }, addedLines)).toBe('change')
  })

  it('classifies added lines as change, untouched lines in touched files as existing, and other paths as unknown', () => {
    expect(classifyFindingScope({ path: 'src/app.ts', line: 11, side: 'RIGHT' }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: './src/app.ts', line: 11 }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: 'src\\app.ts', line: 11 }, addedLines)).toBe('change')
    expect(classifyFindingScope({ path: 'src/app.ts', line: 10 }, addedLines)).toBe('existing')
    expect(classifyFindingScope({ path: 'src/deletions-only.ts', line: 1 }, addedLines)).toBe('existing')
    expect(classifyFindingScope({ path: 'src/untouched.ts', line: 5 }, addedLines)).toBe('unknown')
  })

  it('returns unknown when path or line is missing or invalid', () => {
    expect(classifyFindingScope({ path: 'src/app.ts' }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ line: 11 }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ path: 'src/app.ts', line: 0 }, addedLines)).toBe('unknown')
    expect(classifyFindingScope({ path: 'src/app.ts', line: -3 }, addedLines)).toBe('unknown')
  })
})

describe('detectRevertTarget', () => {
  const SHA = '186f9b7c4d2e8a9b0c1d2e3f4a5b6c7d8e9f0a1b'

  it('detects GitHub Revert PRs with PR number and commit SHA', () => {
    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      'Reverts harlan-zw/pulld#42',
    )).toEqual({ targetRepo: 'harlan-zw/pulld', targetPrNumber: 42 })

    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      `Reverts harlan-zw/pulld#42\n\nThis reverts commit ${SHA.toUpperCase()}.`,
    )).toEqual({ targetRepo: 'harlan-zw/pulld', targetPrNumber: 42, targetSha: SHA })

    expect(detectRevertTarget(
      'Revert "feat: add cache"',
      'Reverts https://github.com/harlan-zw/pulld/pull/108',
    )).toEqual({ targetRepo: 'harlan-zw/pulld', targetPrNumber: 108 })

    expect(detectRevertTarget(
      'Revert "feat: add cache (#77)"',
    )).toEqual({ targetPrNumber: 77 })
  })

  it('detects conventional revert prefixes and standalone git revert bodies', () => {
    expect(detectRevertTarget('revert: undo broken migration')).toEqual({})
    expect(detectRevertTarget(
      'revert(auth): roll back token cache',
      `This reverts commit ${SHA}`,
    )).toEqual({ targetSha: SHA })
    expect(detectRevertTarget(
      'Undo bad deploy',
      `This reverts commit ${SHA}.`,
    )).toEqual({ targetSha: SHA })
  })

  it('returns null for normal PRs that are not reverts', () => {
    expect(detectRevertTarget('feat: add interactive controls')).toBeNull()
    expect(detectRevertTarget('fix: revert button alignment', 'Fixes spacing in toolbar.')).toBeNull()
    expect(detectRevertTarget('chore: bump version', 'Related to #42')).toBeNull()
  })
})
