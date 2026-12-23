import type { Arm, ArmResult, Effort, RunSetup } from './lib/arms.ts'
import type { BenchCase } from './lib/cases.ts'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { ARMS, buildOf, runArm } from './lib/arms.ts'
import { cleanGit, loadCases, pickCase, prepareCase } from './lib/cases.ts'
import { checkLine, indexPatch } from './lib/findings.ts'

const USAGE = `Runs one saved pull request through each reviewer and compares what they show.

  node bench/run.ts --pr 0

  --pr <n>           Case to run, 0 to 9. Required.
  --arm <a,b>        ${ARMS.join(', ')}. Default: all.
  --model <name>     Default: claude-sonnet-5-5. Every arm uses the same one.
  --effort <level>   low, medium or high. Default: medium.
  --max-starts <n>   Stop before this many agent starts. Default: 8.
  --out <folder>     Default: .data/bench
  --dry-run          Prepare the checkout and stop before any agent starts.
`

function describeSetup({ model, effort, build }: RunSetup): string {
  return [model, `${effort} effort`, build && `build ${build}`].filter(Boolean).join(', ')
}

/** Lines to print. Counts are raw. A person must decide which findings are right. */
export function formatComparison(entry: BenchCase, results: readonly ArmResult[], patchText: string): string {
  const patch = indexPatch(patchText)
  const lines = [`${entry.repo}#${entry.pr}`, '']
  const rows = results.map((result) => {
    const places = result.findings.map(finding => checkLine(finding, patch))
    return [
      result.arm,
      result.status,
      String(result.findings.filter(finding => !finding.minor).length),
      String(result.findings.filter(finding => finding.minor).length),
      `${places.filter(place => place === 'changed').length} of ${places.length}`,
      `${Math.round(result.ms / 1000)}s`,
      result.costUsd === null ? '?' : `$${result.costUsd.toFixed(2)}`,
    ]
  })
  const table = [['Reviewer', 'Result', 'Problems', 'Minor', 'On a changed line', 'Time', 'List price'], ...rows]
  const widths = table[0]!.map((_, column) => Math.max(...table.map(row => row[column]!.length)))
  lines.push(...table.map(row => row.map((cell, column) => cell.padEnd(widths[column]!)).join('  ').trimEnd()))
  for (const result of results) {
    lines.push('', `## ${result.arm} (${describeSetup(result)})`, ...(result.detail ? [result.detail] : []))
    if (result.status === 'finished' && result.findings.length === 0)
      lines.push('Showed no problems.')
    lines.push(...result.findings.map((finding, index) => `${index + 1}. ${finding.path ?? 'no file'}${finding.line ? `:${finding.line}` : ''}  ${finding.text.slice(0, 220)}`))
  }
  lines.push('', '## Known bugs in this change')
  lines.push(...(entry.bugs.length ? entry.bugs.map(bug => `${bug.id} ${bug.severity}  ${bug.says}`) : ['None that we know of. Each problem shown needs a check.']))
  lines.push('', 'This is one run on one pull request. It cannot rank the reviewers.')
  return lines.join('\n')
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'pr': { type: 'string' },
      'arm': { type: 'string', default: ARMS.join(',') },
      'model': { type: 'string', default: 'claude-sonnet-5-5' },
      'effort': { type: 'string', default: 'medium' },
      'max-starts': { type: 'string', default: '8' },
      'out': { type: 'string', default: '.data/bench' },
      'dry-run': { type: 'boolean', default: false },
      'help': { type: 'boolean', default: false },
    },
  })
  if (values.help || values.pr === undefined) {
    process.stdout.write(USAGE)
    process.exitCode = values.help ? 0 : 1
    return
  }
  const arms = values.arm.split(',').filter(Boolean) as Arm[]
  const unknown = arms.find(arm => !ARMS.includes(arm))
  const maxStarts = Number(values['max-starts'])
  if (unknown || !['low', 'medium', 'high'].includes(values.effort) || !Number.isSafeInteger(maxStarts) || maxStarts < 1)
    throw new Error(unknown ? `Unknown arm "${unknown}". Use ${ARMS.join(', ')}.` : 'Use --effort low, medium or high, and a whole number for --max-starts.')
  const workDir = resolve(values.out)
  mkdirSync(join(workDir, 'runs'), { recursive: true })
  const entry = pickCase(loadCases(), values.pr)
  const repo = await prepareCase(entry, workDir)
  const patch = cleanGit(repo, 'diff', '-M', '--unified=3', 'main...HEAD')
  if (values['dry-run']) {
    process.stdout.write(`Ready: ${repo}\n`)
    return
  }
  const results: ArmResult[] = []
  let starts = 0
  for (const arm of arms) {
    const out = join(workDir, 'runs', `${entry.id}-${arm}`)
    const setup = { model: values.model, effort: values.effort as Effort, build: buildOf(arm) }
    if (existsSync(`${out}.json`)) {
      const saved = JSON.parse(readFileSync(`${out}.json`, 'utf8')) as ArmResult
      if (saved.model !== setup.model || saved.effort !== setup.effort || saved.build !== setup.build)
        throw new Error(`The saved run of ${arm} used ${describeSetup(saved)}. You asked for ${describeSetup(setup)}. Use another --out folder, or delete ${out}.json.`)
      results.push(saved)
      console.error(`${arm}: using the saved run. Delete ${out}.json to run it again.`)
      continue
    }
    // A review can start a second turn, for security.
    if (starts + (arm === 'code-review' || arm === 'plain' ? 1 : 2) > maxStarts) {
      console.error(`Stopped before ${arm}: --max-starts is ${maxStarts}.`)
      break
    }
    console.error(`${arm}: running...`)
    const result = await runArm(arm, repo, out, { workDir, ...setup })
    starts += result.starts
    results.push(result)
    if (result.status === 'limit') {
      console.error(`Stopped: ${result.detail ?? 'plan limit'}`)
      process.exitCode = 9
      break
    }
  }
  process.stdout.write(`${formatComparison(entry, results, patch)}\n`)
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
