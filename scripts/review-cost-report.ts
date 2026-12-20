import { strict as assert } from 'node:assert'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scenarios = {
  action: 'GitHub · primary',
  cli: 'Local CLI · two passes',
  http: 'Local HTTP · two passes',
}

function object(value: unknown): asserts value is Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value), 'Expected a measurement object.')
}

function tokens(value: unknown): number {
  assert(typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000, 'Invalid token count.')
  return value
}

// Only trusted labels, validated commit IDs and numbers enter the comment.
export function renderReviewCost(report: unknown, target: { number: number, head: string }): string {
  object(report)
  assert(report.number === target.number && Number.isSafeInteger(target.number) && target.number > 0, 'Wrong pull request.')
  assert(report.head === target.head && /^[a-f0-9]{40}$/.test(target.head), 'Wrong head commit.')
  assert(typeof report.base === 'string' && /^[a-f0-9]{40}$/.test(report.base), 'Invalid base commit.')
  const { before, after } = report
  object(before)
  object(after)
  let changed = false
  const rows = Object.entries(scenarios).map(([key, name]) => {
    const a = tokens(before[key])
    const b = tokens(after[key])
    const delta = b - a
    changed ||= delta !== 0
    const percent = delta ? `${delta > 0 ? '+' : '−'}${(Math.abs(delta) * 100 / a).toFixed(1)}%` : '0%'
    return `| ${name} | ${a.toLocaleString('en-US')} | ${b.toLocaleString('en-US')} | ${percent} | $${(b * 100 * 3 / 1_000_000).toFixed(2)} |`
  })
  const table = [
    '| Review | Base tokens | PR tokens | Change | 100 PRs |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...rows,
  ].join('\n')
  return [
    '### 📊 Emulated review cost',
    `Base \`${report.base.slice(0, 7)}\` → PR \`${target.head.slice(0, 7)}\``,
    changed ? table : `<details><summary>Input tokens unchanged</summary>\n\n${table}\n\n</details>`,
    '<sub>Automated benchmark · Fixed fixture · o200k_base · 100 reviews at an illustrative $3 per million input tokens. Excludes output, caching and exploration. No live model calls.</sub>',
  ].join('\n\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2]!
  const stat = lstatSync(file)
  assert(stat.isFile() && stat.size <= 4096, 'Expected a small JSON report.')
  console.log(renderReviewCost(JSON.parse(readFileSync(file, 'utf8')), {
    number: Number(process.env.PR_NUMBER),
    head: process.env.HEAD_SHA ?? '',
  }))
}
