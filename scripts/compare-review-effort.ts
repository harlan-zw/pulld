import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { isPlainObject } from '../src/types.ts'
import { historyCases } from './review-history.ts'

function parseHistory(report: unknown, tier: 'standard' | 'fast') {
  if (!isPlainObject(report) || typeof report.revision !== 'string' || !/^[a-f0-9]{40}$/.test(report.revision)
    || !Array.isArray(report.results) || report.results.length !== historyCases.length) {
    throw new Error(`Supply a complete ${tier} history report with a Git revision.`)
  }

  const rows: unknown[] = report.results
  const totals = { starts: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, missingUsage: 0 }
  let model: string | undefined

  function outcome(review: unknown, side: 'clean' | 'broken') {
    if (!isPlainObject(review) || review.backend !== 'codex' || typeof review.model !== 'string'
      || !review.model.trim() || !isPlainObject(review.trial) || review.trial.tier !== tier) {
      throw new Error(`Each ${tier} review must use Codex with a pinned model and matching tier.`)
    }
    model ??= review.model
    if (model !== review.model)
      throw new Error('Use one model for every review.')

    const counts = review.trial.attempts
    if (!isPlainObject(counts))
      throw new Error('Missing provider attempt counts.')
    for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
      const n = counts[key]
      if (typeof n !== 'number' || n < 0 || !Number.isSafeInteger(n) || !Number.isSafeInteger(totals[key] + n))
        throw new Error(`Invalid provider count for ${key}.`)
      totals[key] += n
    }
    if (!counts.starts || Number(counts.missingUsage) > Number(counts.starts) || Number(counts.cachedInputTokens) > Number(counts.inputTokens))
      throw new Error('Inconsistent provider attempt counts.')

    const { verdict, outcome } = review
    const blocked = verdict === 'blocked' || verdict === 'dismiss'
    if (!blocked && verdict !== 'review' && verdict !== 'ready')
      throw new Error('Missing review verdict.')
    if (side === 'clean') {
      if (outcome === 'quiet' || outcome === 'false_blocker' || outcome === 'noise')
        return outcome
    }
    else {
      if (outcome === 'caught')
        return blocked ? 'blocking' : 'advisory'
      if (outcome === 'missed' || outcome === 'unverified')
        return outcome
    }
    throw new Error(`Invalid ${side} outcome.`)
  }

  const cases = historyCases.map(({ file, fix }) => {
    const pair = rows.find(row => isPlainObject(row) && row.file === file && row.fix === fix)
    if (!isPlainObject(pair))
      throw new Error(`Missing fixture for ${file} at ${fix}.`)
    return { clean: outcome(pair.clean, 'clean'), broken: outcome(pair.broken, 'broken') }
  })
  return { revision: report.revision, model, cases, totals }
}

export function compareReviewEffort(standard: unknown, fast: unknown) {
  const a = parseHistory(standard, 'standard')
  const b = parseHistory(fast, 'fast')
  if (a.revision !== b.revision || a.model !== b.model)
    throw new Error('Compare runs from the same revision and model.')
  return {
    revision: a.revision,
    model: a.model,
    cases: historyCases.map(({ file }, i) => ({ file, standard: a.cases[i]!, fast: b.cases[i]! })),
    usage: a.totals.missingUsage || b.totals.missingUsage ? null : { standard: a.totals, fast: b.totals },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [standard, fast] = process.argv.slice(2)
  if (!standard || !fast || process.argv.length !== 4)
    throw new Error('Supply standard.json followed by fast.json.')
  const load = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'))
  console.log(JSON.stringify(compareReviewEffort(load(standard), load(fast)), null, 2))
}
