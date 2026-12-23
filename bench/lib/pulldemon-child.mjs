// Runs inside the bench sandbox. Reviews the mounted checkout with one Pulldemon build and prints JSON.
// Changes from `pulldemon review`, the same for each build: the model and effort are fixed, and the
// bench sandbox replaces the one that Pulldemon starts for each turn.
import { spawn } from 'node:child_process'
import process from 'node:process'

const [indexUrl, driversUrl, model, tier] = process.argv.slice(2)
async function main() {
  const { runLocalReview, formatLocalReviewTerminalOutput } = await import(indexUrl)
  const { createClaudeDriver } = await import(driversUrl)
  // Pulldemon reports a plan limit only when it is reached. Keep the earlier warnings too.
  const events = []
  const spawnAndListen = (...args) => {
    const child = spawn(...args)
    let line = ''
    child.stdout.on('data', (chunk) => {
      const lines = (line + chunk).split('\n')
      line = lines.pop()
      events.push(...lines.filter(text => text.includes('"rate_limit_event"')))
    })
    return child
  }
  const base = createClaudeDriver({ env: process.env, spawn: spawnAndListen })
  const turns = []
  const log = []
  const pinned = turn => async (context) => {
    const started = Date.now()
    const { wrapCommand: _own, ...sandbox } = context.sandbox
    const result = await turn({ ...context, sandbox, job: { ...context.job, modelTier: tier } })
    turns.push({ ms: Date.now() - started, systemPrompt: context.systemPrompt, userPrompt: context.userPrompt, result })
    return result
  }
  const driver = {
    ...base,
    probe: async () => ({ kind: 'claude', id: 'claude', ready: true, detail: 'Authenticated.' }),
    run: pinned(base.run),
    ...(base.review ? { review: pinned(base.review) } : {}),
  }
  const result = await runLocalReview({
    cwd: process.cwd(),
    baseRef: 'main',
    drivers: [driver],
    driver: 'claude',
    model,
    unsafeNoSandbox: true,
    env: process.env,
    profilePath: '/nonexistent/profile.yaml',
    onLog: line => log.push(line),
  })
  process.stdout.write(JSON.stringify({ result, turns, events, log, terminal: result._tag === 'Ok' ? formatLocalReviewTerminalOutput(result.value) : null }))
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`)
  process.exitCode = 1
})
