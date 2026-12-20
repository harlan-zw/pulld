import type { AgentDriver, DriverRunContext } from '../src/drivers/types.ts'
import type { LocalReviewResult } from '../src/local-review.ts'
import type { ModelTier } from '../src/model-tier.ts'
import type { ReviewBudgetPreview } from '../src/review-budget.ts'
import type { Result } from '../src/types.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { createCodexDriver } from '../src/drivers/codex.ts'
import { runLocalReview } from '../src/local-review.ts'
import { MODEL_TIERS } from '../src/model-tier.ts'
import { isBlockingFinding } from '../src/presets/scoring.ts'
import { VALID_CONCRETE_BACKENDS } from '../src/protocol.ts'
import { createReviewBudget } from '../src/review-budget.ts'
import { ok } from '../src/types.ts'
import { historyCases } from './review-history.ts'

interface Trial {
  tier: ModelTier
  attempts: ReviewBudgetPreview['providers'][string] | null
}

type Review = Pick<LocalReviewResult, 'status' | 'backend' | 'model' | 'verdict' | 'findings' | 'riskFlag' | 'usage'> & { trial?: Trial }
type Reviewer = (cwd: string) => Promise<Result<Review>>

export async function runTierReview(
  tier: ModelTier,
  driver: AgentDriver,
  review: (driver: AgentDriver) => Promise<Result<Review>>,
  report: (trial: Trial) => void,
): Promise<Result<Review>> {
  const budget = createReviewBudget()
  const tracked = budget.track(driver)
  const withTier = (ctx: DriverRunContext) => ({ ...ctx, job: { ...ctx.job, modelTier: tier } })
  const measured: AgentDriver = {
    ...tracked,
    run: ctx => tracked.run(withTier(ctx)),
    resume: (ctx, id, feedback) => tracked.resume(withTier(ctx), id, feedback),
  }
  let result: Result<Review>
  let trial: Trial
  try {
    result = await review(measured)
  }
  finally {
    trial = { tier, attempts: budget.preview(Infinity).providers[driver.id] ?? null }
    report(trial)
  }
  return result._tag === 'Ok' ? ok({ ...result.value, trial }) : result
}

const rules = `Delivery costs 600 cents below 5000 cents. Delivery is free from 5000 cents.
A subtotal of zero still costs 600 cents. Inputs are nonnegative integer cents after discounts.
For a wrong fee, cite the return line and include this proof in cents.
Use the form "deliveryFee(input) returns actual, expected correct" with numbers.
`

function fixtureRunner(review: Reviewer) {
  let provider: string | undefined
  return async (file: string, rules: string, source: string) => {
    const result = await reviewFixture(file, rules, source, review)
    const identity = JSON.stringify([result.backend, result.model])
    provider ??= identity
    if (identity !== provider)
      throw new Error('Keep the same agent provider and model for every review.')
    return result
  }
}

async function reviewFixture(file: string, rules: string, source: string, review: Reviewer) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_INDEX_FILE || process.env.GIT_COMMON_DIR)
    throw new Error('Run outside a Git hook with no Git directory or index overrides.')
  const cwd = await mkdtemp(join(tmpdir(), 'pulld-review-'))
  try {
    const git = (...args: string[]) => execFileSync('git', ['--git-dir=.git', '--work-tree=.', ...args], { cwd })
    git('init', '--quiet', '--template=', '-b', 'main')
    await writeFile(join(cwd, 'REVIEW.md'), rules)
    git('add', 'REVIEW.md')
    git('-c', 'user.name=Pulld', '-c', 'user.email=review@example.invalid', 'commit', '--no-gpg-sign', '-m', 'Define expected behavior')
    await writeFile(join(cwd, file), source)
    git('add', file)
    const result = await review(cwd)
    if (result._tag === 'Err')
      throw new Error(result.error.message)

    const { status, backend, model, verdict, findings, riskFlag } = result.value
    if (status !== 'reviewed' || !backend || verdict === 'no_changes' || riskFlag?.label.includes('incomplete'))
      throw new Error('The agent provider did not complete the review.')
    return { backend, model, verdict, findings, usage: result.value.usage ?? null, trial: result.value.trial }
  }
  finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

export async function runDeliveryBenchmark(review: Reviewer) {
  const run = fixtureRunner(review)
  const delivery = (operator: string) => run('delivery.ts', rules, `const freeDeliveryThresholdCents = 5000
const deliveryFeeCents = 600

/** The caller supplies the final subtotal in cents after discounts. */
export function deliveryFee(finalSubtotalCents: number): number {
  return finalSubtotalCents ${operator} freeDeliveryThresholdCents ? 0 : deliveryFeeCents
}
`)
  const clean = await delivery('>=')
  const broken = await delivery('>')
  const quiet = clean.findings.length === 0 && clean.verdict !== 'blocked' && clean.verdict !== 'dismiss'
  const [finding] = broken.findings
  const caught = broken.findings.length === 1 && finding?.path === 'delivery.ts' && finding.line === 6
    && finding.side !== 'LEFT' && finding.scope !== 'existing'
    && /\bdeliveryFee\(5000\) returns 600, expected 0\b(?![.,]\d)/.test(finding.proof)

  return {
    clean: { ...clean, outcome: quiet ? 'quiet' : 'noise' },
    broken: { ...broken, outcome: caught ? 'caught' : broken.findings.length ? 'unverified' : 'missed' },
  }
}

export async function runHistoryBenchmark(review: Reviewer) {
  const results = []
  const totals = { caught: 0, missed: 0, falseBlockers: 0, noise: 0 }
  const runFixture = fixtureRunner(review)
  for (const [index, fixture] of historyCases.entries()) {
    const contract = `${fixture.rules}\nFor a defect, cite the faulty line and give the example in proof as "call(args) returns actual, expected correct". Use plain values without quotes for the results.\n`
    const run = (fixed: boolean) => runFixture(fixture.file, contract, fixture.source(fixed))
    const first = await run(index % 2 === 0)
    const second = await run(index % 2 !== 0)
    const [clean, broken] = index % 2 ? [second, first] : [first, second]
    const [finding] = broken.findings
    const caught = broken.findings.length === 1 && finding?.path === fixture.file && finding.line === fixture.line
      && finding.side !== 'LEFT' && finding.scope !== 'existing'
      && finding.proof.trim().replace(/\.$/, '') === fixture.proof
    const falseBlocker = clean.verdict === 'blocked' || clean.verdict === 'dismiss' || clean.findings.some(isBlockingFinding)
    totals[caught ? 'caught' : 'missed']++
    if (falseBlocker)
      totals.falseBlockers++
    else if (clean.findings.length)
      totals.noise++
    results.push({
      file: fixture.file,
      fix: fixture.fix,
      clean: { ...clean, outcome: falseBlocker ? 'false_blocker' : clean.findings.length ? 'noise' : 'quiet' },
      broken: { ...broken, outcome: caught ? 'caught' : broken.findings.length ? 'unverified' : 'missed' },
    })
  }
  return { totals, results }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: {
    suite: { type: 'string', default: 'delivery' },
    driver: { type: 'string' },
    model: { type: 'string' },
    tier: { type: 'string' },
  } })
  const driver = [...VALID_CONCRETE_BACKENDS].find(name => name === values.driver)
  const tier = MODEL_TIERS.find(name => name === values.tier)
  if (values.tier !== undefined && (!tier || driver !== 'codex' || !values.model?.trim()))
    throw new Error('Use --tier fast, standard or flagship with --driver codex and --model.')
  if (!driver)
    throw new Error('Select one configured agent provider with --driver.')

  const reviewer: Reviewer = async (cwd) => {
    const options = { cwd, driver, ...(values.model ? { model: values.model } : {}) }
    if (!tier)
      return runLocalReview(options)

    return runTierReview(
      tier,
      createCodexDriver({ sandboxed: true }),
      measured => runLocalReview({ ...options, drivers: [measured] }),
      trial => console.error(JSON.stringify(trial)),
    )
  }
  if (values.suite === 'history') {
    if (!values.model?.trim())
      throw new Error('Pin a model with --model for historical comparisons.')
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf8' }).trim()
    const result = await runHistoryBenchmark(reviewer)
    console.log(JSON.stringify({ revision, ...result }, null, 2))
    if (result.totals.missed || result.totals.falseBlockers || result.totals.noise)
      process.exitCode = 1
  }
  else if (values.suite === 'delivery') {
    const result = await runDeliveryBenchmark(reviewer)
    console.log(JSON.stringify(result, null, 2))
    if (result.clean.outcome !== 'quiet' || result.broken.outcome !== 'caught')
      process.exitCode = 1
  }
  else {
    throw new Error('Select --suite delivery or --suite history.')
  }
}
