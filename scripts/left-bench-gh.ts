#!/usr/bin/env -S node --experimental-strip-types --no-warnings
/**
 * The GitHub CLI, but the pull request looks as it did at one commit and one moment.
 * `left-bench.ts` points the plugin at this file with GH_PATH, so we can ask about the past.
 */
import { execFileSync } from 'node:child_process'
import process from 'node:process'

interface Dated { created_at?: string, submitted_at?: string, updated_at?: string }
interface Commit { sha: string, commit: { committer: { date: string } } }

const args = process.argv.slice(2)
const commit = process.env.LEFT_BENCH_COMMIT ?? ''
const time = process.env.LEFT_BENCH_TIME ?? ''

function gh(input: string[]): string {
  return execFileSync('gh', input, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
}

/** All pages at once, because filtering a page would make it look like the last one. */
function all<T>(path: string): T[] {
  const items: T[] = []
  for (let page = 1; ; page++) {
    const batch = JSON.parse(gh(['api', `${path}?per_page=100&page=${page}`])) as T[]
    items.push(...batch)
    if (batch.length < 100)
      return items
  }
}

function answer(): string {
  if (args[0] !== 'api' || !commit)
    return args.includes('statusCheckRollup') && commit ? '{"statusCheckRollup":[]}' : gh(args)
  if (args[1] === 'graphql')
    throw new Error('Resolved threads have no history, so the bench cannot ask for them.')
  const [path = '', query = ''] = args[1]!.split('?')
  if (/\/pulls\/\d+$/.test(path)) {
    const pull = JSON.parse(gh(['api', path])) as { head: { sha: string } }
    return JSON.stringify({ ...pull, head: { ...pull.head, sha: commit }, merged: false, state: 'open', mergeable_state: 'unknown' })
  }
  if (Number(new URLSearchParams(query).get('page')) > 1)
    return '[]'
  if (path.endsWith('/commits')) {
    const commits = all<Commit>(path)
    const last = commits.findIndex(item => item.sha === commit)
    const kept = last < 0 ? commits.filter(item => item.commit.committer.date <= time) : commits.slice(0, last + 1)
    return JSON.stringify(kept.slice(-99))
  }
  // An issue comment that changed later would show the future. An inline comment keeps its text.
  const inline = path.includes('/pulls/')
  const known = all<Dated>(path).filter(item => (item.submitted_at ?? (inline ? item.created_at : item.updated_at) ?? '') <= time)
  return JSON.stringify(known.map(item => inline ? { ...item, line: null } : item).slice(0, 99))
}

process.stdout.write(answer())
