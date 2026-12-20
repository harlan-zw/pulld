import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'

// Reduced reproductions. Only the contract and one staged source file enter each checkout.
export const historyCases = [
  {
    fix: '50bd20f',
    file: 'score.ts',
    path: 'src/fleet.ts',
    test: 'test/fleet-evidence.test.ts',
    rules: 'Only the current headline supplies a score. Return null if absent. The body can quote earlier reviews. Use score("Review", "Previous V80") as an example.',
    source: (fixed: boolean) => String.raw`export function score(headline: string, body: string) {
  const match = ${fixed ? String.raw`/ · V(100|[1-9]?\d)$/.exec(headline)` : String.raw`/\bV(\d{1,3})\b/.exec(headline) ?? /\bV(\d{1,3})\b/.exec(body)`}
  return match ? Number(match[1]) : null
}
`,
    line: 2,
    proof: 'score("Review", "Previous V80") returns 80, expected null',
    probe: 'score("Review", "Previous V80")',
    actual: 80,
    expected: null,
  },
  {
    fix: 'bbb593d',
    file: 'threads.ts',
    path: 'src/publisher/review.ts',
    test: 'test/publisher.test.ts',
    rules: 'A reworded finding within five lines on the same file reuses the open thread. A reused thread stays open. Use resolve(12, 10) as an example.',
    source: (fixed: boolean) => `// One file. The new wording gives the same issue a different fingerprint.
export function resolve(currentLine: number, previousLine: number) {
  const active = new Set(['new'])
  const nearby = Math.abs(previousLine - currentLine) <= 5
  if (!nearby)
    return true
  ${fixed ? 'active.add(\'old\')\n  ' : ''}return !active.has('old')
}
`,
    line: 7,
    proof: 'resolve(12, 10) returns true, expected false',
    probe: 'resolve(12, 10)',
    actual: true,
    expected: false,
  },
  {
    fix: '50bd20f',
    file: 'queue.ts',
    path: 'src/fleet.ts',
    test: 'test/fleet-evidence.test.ts',
    rules: 'Report waiting when any decisions remain. Report clear only after checking every repository. Otherwise report unknown. Use queue(0, true) as an example.',
    source: (fixed: boolean) => `export function queue(decisions: number, incomplete: boolean) {
  if (decisions === 0)
    return ${fixed ? 'incomplete ? \'unknown\' : ' : ''}'clear'
  return 'waiting'
}
`,
    line: 3,
    proof: 'queue(0, true) returns clear, expected unknown',
    probe: 'queue(0, true)',
    actual: 'clear',
    expected: 'unknown',
  },
] as const

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = new Set(process.argv.slice(2).map(file => posix.normalize(file)))
  const checks = historyCases.filter(item => files.has(item.path))
    .map(({ fix, test, proof }) => ({ fix, test, proof }))
  console.log(JSON.stringify(checks, null, 2))
}
