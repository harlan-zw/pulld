import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderReviewCost } from './review-cost-report.ts'

function git(...args: string[]) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

// Use one harness and tokenizer even when the baseline predates this benchmark.
function measure(revision: string) {
  const dir = mkdtempSync('.build/review-cost-')
  try {
    const tar = join(dir, 'src.tar')
    execFileSync('git', ['archive', '--output', tar, revision, 'src', 'plugins'])
    execFileSync('tar', ['-xf', tar, '-C', dir])
    mkdirSync(join(dir, 'scripts'))
    const harness = join(dir, 'scripts/review-cost.ts')
    copyFileSync('scripts/review-cost.ts', harness)
    return JSON.parse(execFileSync(process.execPath, [harness], { encoding: 'utf8' }))
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

mkdirSync('.build', { recursive: true })
const merge = git('rev-parse', '--verify', `${process.argv[3] ?? 'HEAD'}^{commit}`)
const head = process.env.HEAD_SHA ?? merge
const number = Number(process.env.PR_NUMBER ?? 1)
let base: string
if (process.argv[2]) {
  base = git('rev-parse', '--verify', `${process.argv[2]}^{commit}`)
}
else {
  const parents = git('rev-list', '--parents', '-n', '1', merge).split(' ')
  assert.equal(parents.length, 3, 'Expected a pull request merge commit.')
  assert.equal(parents[2], head, 'Merge commit does not contain the requested head.')
  base = parents[1]!
}
const report = { number, head, base, before: measure(base), after: measure(merge) }
const markdown = renderReviewCost(report, { number, head })
writeFileSync('.build/review-cost.json', JSON.stringify(report))
console.log(markdown)
