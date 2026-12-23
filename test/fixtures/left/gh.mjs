#!/usr/bin/env node
// A stand-in for the GitHub CLI. It answers from the JSON file in FAKE_GH and logs each call.
import { appendFileSync, readFileSync } from 'node:fs'
import process from 'node:process'

const args = process.argv.slice(2)
appendFileSync(`${process.env.FAKE_GH}.log`, `${JSON.stringify(args)}\n`)
const world = JSON.parse(readFileSync(process.env.FAKE_GH, 'utf8'))

function fail(message) {
  process.stderr.write(`${message}\n`)
  process.exit(1)
}

if (world.fail)
  fail(world.fail)

if (args[0] === 'pr' && args[1] === 'view') {
  if (args.includes('statusCheckRollup'))
    process.stdout.write(JSON.stringify({ statusCheckRollup: world.checks === undefined ? [] : world.checks }))
  else if (world.current === null)
    fail('no pull requests found for branch "topic"')
  else
    process.stdout.write(JSON.stringify({ url: `https://github.com/acme/app/pull/${world.number}` }))
}
else if (args[0] === 'api' && args[1] === 'graphql') {
  if (!world.resolved)
    fail('gh: Resource not accessible by personal access token')
  const nodes = world.resolved.map(id => ({ isResolved: true, comments: { nodes: [{ fullDatabaseId: String(id) }] } }))
  process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } }))
}
else if (args[0] === 'api') {
  const url = new URL(args[1], 'https://api.github.com/')
  const page = Number(url.searchParams.get('page') ?? 1)
  const size = Number(url.searchParams.get('per_page') ?? 30)
  const root = `/repos/acme/app/`
  const lists = {
    [`${root}pulls/${world.number}/comments`]: world.inline,
    [`${root}pulls/${world.number}/reviews`]: world.reviews,
    [`${root}pulls/${world.number}/commits`]: world.commits,
    [`${root}issues/${world.number}/comments`]: world.comments,
  }
  if (url.pathname === `${root}pulls/${world.number}`)
    process.stdout.write(JSON.stringify(world.pull))
  else if (lists[url.pathname])
    process.stdout.write(JSON.stringify(lists[url.pathname].slice((page - 1) * size, page * size)))
  else
    fail(`gh: Not Found (HTTP 404)`)
}
else {
  fail(`unexpected gh call: ${args.join(' ')}`)
}
