import type { Arm, ArmResult } from './lib/arms.ts'
import type { BenchCase } from './lib/cases.ts'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { ARMS } from './lib/arms.ts'
import { loadCases } from './lib/cases.ts'

const USAGE = `Scores saved runs without showing the judge which reviewer wrote what.

  node bench/score.ts --blind                Write judge.txt, a mixed list with random ids.
  node bench/score.ts --labels labels.txt    Count the labels and print the table.

A label line is "F1a2b3c | HIT | 4.a". Use HIT with the id of a known bug, VALID for a real problem
that is not in the list, USELESS for a trivial or repeated one, and FALSE for a wrong one.
`
const LABELS = ['HIT', 'VALID', 'USELESS', 'FALSE'] as const
type Label = typeof LABELS[number]

interface Judged { id: string, entry: BenchCase, arm: Arm, text: string }

function savedRuns(cases: readonly BenchCase[], out: string): { entry: BenchCase, result: ArmResult }[] {
  return cases.flatMap(entry => ARMS.flatMap((arm) => {
    const file = join(out, 'runs', `${entry.id}-${arm}.json`)
    return existsSync(file) ? [{ entry, result: JSON.parse(readFileSync(file, 'utf8')) as ArmResult }] : []
  }))
}

/** Gives every finding an id that says nothing about its reviewer, and sorts by that id within a case. */
export function mixFindings(runs: readonly { entry: BenchCase, result: ArmResult }[]): Judged[] {
  return runs.flatMap(({ entry, result }) => result.findings.map((finding, index) => ({
    id: `F${createHash('sha256').update(`${entry.id} ${result.arm} ${index} ${finding.text}`).digest('hex').slice(0, 6)}`,
    entry,
    arm: result.arm,
    text: `${finding.path ?? 'no file'}${finding.line ? `:${finding.line}` : ''}  ${finding.text.replace(/^(?:nit|pre-existing|important)\b[:,]?\s*/i, '')}`,
  }))).sort((a, b) => a.entry.id.localeCompare(b.entry.id, 'en', { numeric: true }) || a.id.localeCompare(b.id))
}

export function parseLabels(text: string): Map<string, { label: Label, bugs: string[] }> {
  const labels = new Map<string, { label: Label, bugs: string[] }>()
  for (const line of text.split('\n')) {
    const [id, label, bugs = ''] = line.split('|').map(part => part.trim())
    if (id && LABELS.includes(label as Label))
      labels.set(id, { label: label as Label, bugs: bugs.match(/\d+\.[a-z]/g) ?? [] })
  }
  return labels
}

export function countLabels(findings: readonly Judged[], labels: ReturnType<typeof parseLabels>) {
  const missing = findings.filter(finding => !labels.has(finding.id))
  if (missing.length)
    throw new Error(`${missing.length} findings have no label: ${missing.map(finding => finding.id).slice(0, 5).join(', ')}.`)
  const known = new Set(findings.map(finding => finding.id))
  const stray = [...labels.keys()].filter(id => !known.has(id))
  if (stray.length)
    throw new Error(`These labels fit no finding: ${stray.slice(0, 5).join(', ')}. Use the judge.txt of these runs.`)
  for (const { id, entry } of findings) {
    const { label, bugs } = labels.get(id)!
    if (label === 'HIT' ? !bugs.length || bugs.some(bug => !entry.bugs.some(one => one.id === bug)) : bugs.length)
      throw new Error(`The label of ${id} is wrong. A HIT needs a known bug of case ${entry.id}, and no other label has one.`)
  }
  return ARMS.map((arm) => {
    const own = findings.filter(finding => finding.arm === arm).map(finding => labels.get(finding.id)!)
    const count = (label: Label) => own.filter(entry => entry.label === label).length
    return { arm, shown: own.length, bugs: new Set(own.flatMap(entry => entry.label === 'HIT' ? entry.bugs : [])), valid: count('VALID'), useless: count('USELESS'), wrong: count('FALSE') }
  })
}

function main(): void {
  const { values } = parseArgs({ options: { blind: { type: 'boolean' }, labels: { type: 'string' }, out: { type: 'string', default: '.data/bench' } } })
  const out = resolve(values.out)
  const cases = loadCases()
  const runs = savedRuns(cases, out)
  const findings = mixFindings(runs)
  if (values.blind) {
    const sections = cases.filter(entry => runs.some(run => run.entry === entry)).map(entry => [
      `# Case ${entry.id}. ${entry.repo}#${entry.pr}`,
      ...entry.bugs.map(bug => `Known bug ${bug.id}: ${bug.says}`),
      '',
      ...findings.filter(finding => finding.entry === entry).map(finding => `${finding.id} | ${finding.text}`),
    ].join('\n'))
    writeFileSync(join(out, 'judge.txt'), `${sections.join('\n\n')}\n`)
    process.stdout.write(`Wrote ${findings.length} findings to ${join(out, 'judge.txt')}\n`)
    return
  }
  if (!values.labels) {
    process.stdout.write(USAGE)
    process.exitCode = 1
    return
  }
  for (const row of countLabels(findings, parseLabels(readFileSync(values.labels, 'utf8')))) {
    const own = runs.filter(run => run.result.arm === row.arm)
    const bugs = own.flatMap(run => run.entry.bugs)
    if (own.length)
      process.stdout.write(`${row.arm}: ${own.filter(run => run.result.status === 'finished').length} of ${own.length} cases finished. Known bugs ${row.bugs.size} of ${bugs.length} in those cases. Shown ${row.shown}: ${row.valid} other real, ${row.useless} useless, ${row.wrong} wrong.\n`)
  }
}

if (import.meta.main)
  main()
