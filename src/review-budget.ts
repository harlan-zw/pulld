import type { AgentDriver, DriverRunContext, DriverTurnResult } from './drivers/types.ts'
import type { ConcreteAgentBackend } from './protocol.ts'
import type { Result } from './types.ts'

const MAX_RUNS = 1000

function emptyUsage() {
  return { starts: 0, missingUsage: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
}

type ProviderUsage = ReturnType<typeof emptyUsage>
type RevisionGroup = 'firstObserved' | 'newHead' | 'sameHead' | 'unlinked'

function addUsage(total: ProviderUsage, usage: ProviderUsage) {
  total.starts += usage.starts
  total.missingUsage += usage.missingUsage
  total.inputTokens += usage.inputTokens
  total.cachedInputTokens += usage.cachedInputTokens
  total.outputTokens += usage.outputTokens
}

export interface ReviewBudgetPreview {
  limit: number
  starts: number
  startsThatFit: number
  runs: number
  wouldDefer: number
  truncated: boolean
  pullRequests: { observed: number, anyRunFits: number, lastRunFits: number }
  providers: Record<string, ProviderUsage>
  byRevision: Record<RevisionGroup, ProviderUsage & { runs: number }>
}

export function createReviewBudget() {
  const runs = new Map<string, { pr: string | undefined, group: RevisionGroup, providers: Map<ConcreteAgentBackend, ProviderUsage> }>()
  const headsByPr = new Map<string, Set<string>>()
  let truncated = false

  function classify(pr: string | undefined, head: string): RevisionGroup {
    if (!pr)
      return 'unlinked'
    const heads = headsByPr.get(pr)
    if (!heads) {
      headsByPr.set(pr, new Set([head]))
      return 'firstObserved'
    }
    if (heads.has(head))
      return 'sameHead'
    heads.add(head)
    return 'newHead'
  }

  // Correlation is advisory. No routing or permission decision uses job metadata.
  async function observe(id: ConcreteAgentBackend, ctx: DriverRunContext, start: () => Promise<Result<DriverTurnResult>>) {
    const { job } = ctx
    const parent = job.metadata?.reviewRunId
    const runId = typeof parent === 'string' && /^[\w.-]{1,128}$/.test(parent) ? parent : undefined
    if (job.trigger !== 'pr_review' && !(job.trigger === 'repair' && runId))
      return start()

    const { owner, name, prNumber, headSha } = job.repo
    const repo = `${owner}/${name}`.toLowerCase()
    const head = headSha.toLowerCase()
    const key = JSON.stringify([repo, prNumber, head, runId ?? job.id])
    let run = runs.get(key)
    if (!run) {
      if (runs.size >= MAX_RUNS) {
        // Keep the first runs so late follow-ups cannot lose their earlier starts.
        truncated = true
        return start()
      }
      const pr = prNumber === undefined ? undefined : `${repo}#${prNumber}`
      run = { pr, group: classify(pr, head), providers: new Map() }
      runs.set(key, run)
    }
    const usage = run.providers.get(id) ?? emptyUsage()
    run.providers.set(id, usage)
    usage.starts++
    // A cancelled or interrupted driver might never return a report.
    usage.missingUsage++
    const result = await start()
    const report = result._tag === 'Ok' ? result.value.usage : result.error.usage
    if (report) {
      usage.missingUsage--
      usage.inputTokens += report.inputTokens
      usage.cachedInputTokens += report.cachedInputTokens ?? 0
      usage.outputTokens += report.outputTokens
    }
    return result
  }

  function track(driver: AgentDriver): AgentDriver {
    return {
      id: driver.id,
      ...(driver.exclusive ? { exclusive: true } : {}),
      probe: signal => driver.probe(signal),
      run: ctx => observe(driver.id, ctx, () => driver.run(ctx)),
      resume: (ctx, sessionId, feedback) => observe(driver.id, ctx, () => driver.resume(ctx, sessionId, feedback)),
    }
  }

  function preview(limit: number): ReviewBudgetPreview {
    let starts = 0
    let startsThatFit = 0
    let wouldDefer = 0
    const anyRunFits = new Set<string>()
    const lastRunFits = new Set<string>()
    const providers: Record<string, ProviderUsage> = {}
    const byRevision = {
      firstObserved: { runs: 0, ...emptyUsage() },
      newHead: { runs: 0, ...emptyUsage() },
      sameHead: { runs: 0, ...emptyUsage() },
      unlinked: { runs: 0, ...emptyUsage() },
    }
    for (const run of runs.values()) {
      let count = 0
      const group = byRevision[run.group]
      group.runs++
      for (const [id, usage] of run.providers) {
        addUsage(providers[id] ??= emptyUsage(), usage)
        addUsage(group, usage)
        count += usage.starts
      }
      starts += count
      if (startsThatFit + count <= limit) {
        startsThatFit += count
        if (run.pr) {
          anyRunFits.add(run.pr)
          lastRunFits.add(run.pr)
        }
      }
      else {
        wouldDefer++
        if (run.pr)
          lastRunFits.delete(run.pr)
      }
    }
    const pullRequests = { observed: headsByPr.size, anyRunFits: anyRunFits.size, lastRunFits: lastRunFits.size }
    return { limit, starts, startsThatFit, runs: runs.size, wouldDefer, truncated, pullRequests, providers, byRevision }
  }

  return { track, preview }
}
