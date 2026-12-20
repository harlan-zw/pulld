import type { AgentDriver } from '../src/drivers/types.ts'
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getEncoding } from 'js-tiktoken'
import { runActionFromEnv } from '../src/action.ts'
import { buildDriverSystemPrompt, createHttpDriver } from '../src/drivers/index.ts'
import { runLocalReview } from '../src/local-review.ts'
import { parseJobSpec } from '../src/protocol.ts'

const path = 'src/auth/roles.ts'
const review = { type: 'post_review', prNumber: 1, event: 'COMMENT', body: '', comments: [], findings: [] } as const

function fixture(cwd: string) {
  const date = '2025-01-01T00:00:00Z'
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  }).trim()
  git('init', '-q', '-b', 'main')
  git('commit', '-qm', 'base', '--allow-empty')
  const base = git('rev-parse', 'HEAD')
  git('checkout', '-qb', 'feature')
  mkdirSync(join(cwd, 'src/auth'), { recursive: true })
  writeFileSync(join(cwd, path), Array.from({ length: 200 }, (_, i) => `export const role${i} = 'reader-${i}'\n`).join(''))
  git('add', path)
  git('commit', '-qm', 'roles')
  return { cwd, base, head: git('rev-parse', 'HEAD') }
}

type Count = (...parts: string[]) => number

async function actionCost({ cwd, base, head }: ReturnType<typeof fixture>, count: Count) {
  const repository = 'example/project'
  const pr = { number: 1, state: 'open', base: { ref: 'main', sha: base }, head: { ref: 'feature', sha: head, repo: { full_name: repository } } }
  let archive: Uint8Array | undefined
  let request: unknown
  const result = await runActionFromEnv({}, {
    repository,
    workspaceDir: cwd,
    headSha: head,
    expectedBaseSha: base,
    baseRef: 'main',
    prNumber: 1,
    eventName: 'pull_request_target',
    eventPayload: { action: 'opened', pull_request: pr },
    trigger: 'pr_review',
    allowedOutputs: ['post_review'],
    trustTier: 'untrusted',
    relayUrl: 'https://relay.example.org',
    relayToken: 'fixture',
    githubToken: 'fixture',
    dryRun: true,
    postWorkingComment: false,
    onLog: () => {},
    fetch: async (input, init) => {
      const url = String(input)
      if (url.endsWith('/pulls/1'))
        return Response.json(pr)
      if (url.includes('/pulls/1/files'))
        return Response.json([{ filename: path, status: 'added', additions: 200, deletions: 0 }])
      if (url.includes('/issues/1/comments'))
        return Response.json([])
      if (init?.method === 'PUT' && url.includes('/v1/snapshots/')) {
        assert(init.body instanceof Uint8Array)
        archive = init.body
        return Response.json({ url })
      }
      if (init?.method === 'POST' && url.endsWith('/v1/jobs')) {
        request = JSON.parse(String(init.body))
        return Response.json({ message: 'offline' }, { status: 503 })
      }
      return new Response(null, { status: 404 })
    },
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  const job = parseJobSpec(request)
  if (job._tag === 'Err')
    throw new Error(job.error.message)
  assert(archive)
  const file = (name: string) => execFileSync('tar', ['-xOzf', '-', `./.pulld-${name}`], { input: archive, encoding: 'utf8' })
  const patch = file('diff.patch')
  assert(patch.includes('reader-199'))
  return count(buildDriverSystemPrompt(job.value), job.value.prompt, patch, file('context.json'))
}

async function localCost(cwd: string, count: Count, kind: 'cli' | 'http') {
  const turns: number[] = []
  const driver: AgentDriver = kind === 'cli'
    ? {
        id: 'claude',
        probe: async () => ({ id: 'claude', kind: 'claude', ready: true, detail: 'fixture' }),
        run: async ({ systemPrompt, userPrompt, sandbox }) => {
          const file = (name: string) => readFileSync(join(sandbox.workspaceDir, `.pulld-${name}`), 'utf8')
          const patch = file('diff.patch')
          assert(patch.includes('reader-199'))
          turns.push(count(systemPrompt, userPrompt, patch, file('context.json')))
          return { _tag: 'Ok', value: { finalText: '', proposals: [{ ...review, comments: [], findings: [] }] } }
        },
        resume: async () => { throw new Error('Unexpected resume.') },
      }
    : createHttpDriver({
        baseUrl: 'http://127.0.0.1:11434',
        model: 'fixture',
        fetch: async (_, init) => {
          if (init?.method === 'GET')
            return Response.json({ data: [] })
          const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] }
          assert(messages.some(m => m.content.includes('reader-199')))
          turns.push(count(...messages.map(m => m.content)))
          const content = JSON.stringify({ proposals: [review] })
          return Response.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
        },
      })
  const result = await runLocalReview({
    cwd,
    env: { HOME: cwd, XDG_CONFIG_HOME: cwd },
    baseRef: 'main',
    preset: 'strict',
    driver: driver.id,
    drivers: [driver],
    unsafeNoSandbox: true,
    bwrapAvailable: false,
  })
  if (result._tag === 'Err')
    throw new Error(result.error.message)
  assert.equal(result.value.status, 'reviewed')
  assert.equal(turns.length, 2, 'Expected a primary and an independent review.')
  return turns[0]! + turns[1]!
}

export async function measureReviewCost() {
  const encoding = getEncoding('o200k_base')
  const count: Count = (...parts) => parts.reduce((n, part) => n + encoding.encode(part, [], []).length, 0)
  const cwd = mkdtempSync(join(tmpdir(), 'pulld-cost-'))
  try {
    const input = fixture(cwd)
    return {
      action: await actionCost(input, count),
      cli: await localCost(cwd, count, 'cli'),
      http: await localCost(cwd, count, 'http'),
    }
  }
  finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await measureReviewCost()))
