import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { generateE2eeKeyPair, openBytes, sealBytes } from '../src/crypto.ts'
import { createClaudeDriver } from '../src/drivers/index.ts'
import { runLocalReview } from '../src/index.ts'
import { decideProviderAccess } from '../src/trust.ts'
import { err, ok } from '../src/types.ts'

const BASE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const SECRET = 'do-not-send-this-value'
const homes: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const home of homes.splice(0))
    await rm(home, { recursive: true, force: true })
})

function patch(path: string, line: string): string {
  return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+${line}\n`
}

/** Reviews one pull request with a stub model. GitHub is a stub too, and it records each comment. */
async function reviewPullRequest(options: { post?: boolean, movesTo?: string, files?: Record<string, string> } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-statement-'))
  homes.push(home)
  const profilePath = join(home, 'profile.yaml')
  await writeFile(profilePath, '')
  const files = options.files ?? { 'src/a.ts': 'new' }
  const prompts: string[] = []
  const posted: string[] = []
  let pullReads = 0

  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/models'))
      return Response.json({ data: [{ id: 'local' }] })
    prompts.push(String(init?.body))
    const proposal = { type: 'post_review', prNumber: 12, event: 'APPROVE', body: '', comments: [], findings: [], worth: 3, value: 80, visionFit: 'Aligned', scopeFit: 'Focused' }
    return Response.json({ choices: [{ message: { role: 'assistant', content: `\`\`\`pulld-proposals\n${JSON.stringify({ proposals: [proposal] })}\n\`\`\`` } }] })
  })

  const reply = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: exitCode ? 'HTTP 404: Not Found' : '' })
  const review = await runLocalReview({
    prNumber: 12,
    cwd: home,
    profilePath,
    bwrapAvailable: true,
    preset: 'rapid',
    ...(options.post ? { post: true } : {}),
    env: { HOME: home, PATH: home, PULLD_HTTP_BASE_URL: 'http://127.0.0.1:11434', PULLD_HTTP_MODEL: 'local' },
    exec: async (command, args) => {
      const path = args.find(arg => arg.startsWith('repos/') || arg.startsWith('user')) ?? ''
      if (command === 'git')
        return args[0] === 'remote' ? reply('https://github.com/acme/app.git\n') : reply('', 1)
      if (args.includes('comment') || args.some(arg => /^(?:POST|PATCH|PUT)$/.test(arg))) {
        posted.push(args.join(' '))
        return reply('https://github.com/acme/app/pull/12#issuecomment-1\n')
      }
      if (path === 'user')
        return reply('1\n')
      if (path === 'repos/acme/app/pulls/12') {
        const head = pullReads++ > 0 && options.movesTo ? options.movesTo : HEAD
        return reply(JSON.stringify({
          number: 12,
          state: 'open',
          merge_commit_sha: head,
          title: 'Change',
          changed_files: Object.keys(files).length,
          user: { id: 1, login: 'ana', type: 'User' },
          base: { ref: 'main', sha: BASE, repo: { full_name: 'acme/app', private: true } },
          head: { ref: 'x', sha: head, repo: { full_name: 'acme/app' } },
        }))
      }
      if (path.includes('/compare/')) {
        return reply(args.some(arg => arg.includes('diff'))
          ? Object.entries(files).map(([file, line]) => patch(file, line)).join('')
          : JSON.stringify({ files: Object.keys(files).map(filename => ({ filename, status: 'modified', additions: 1, deletions: 1 })) }))
      }
      if (path.includes('/rules/branches/main'))
        return reply(JSON.stringify([{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'test' }] } }]))
      if (path.includes('/branches/main'))
        return reply(JSON.stringify({ protection: { enabled: false, required_status_checks: { contexts: [], checks: [] } } }))
      if (path.includes('/check-runs'))
        return reply(JSON.stringify({ total_count: 1, check_runs: [{ name: 'test', status: 'completed', conclusion: 'success' }] }))
      if (path.includes('/status?'))
        return reply(JSON.stringify({ statuses: [] }))
      if (path.includes('/contents/AGENTS.md')) {
        const text = path.includes(BASE) ? 'RULE FROM THE BASE BRANCH' : 'RULE FROM THE PULL REQUEST'
        return reply(JSON.stringify({ type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64') }))
      }
      return reply('', 1)
    },
  })
  return { review, posted, sent: prompts.join('\n') }
}

/** Runs one Claude turn in the read-only mode that every review uses, and records how Claude starts. */
async function startClaude(guard: 'works' | 'fails') {
  const starts: string[][] = []
  const job: JobSpec = {
    id: 'job',
    repo: { owner: 'acme', name: 'app', headSha: HEAD, baseRef: 'main', prNumber: 12 },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    prompt: 'Review.',
    backend: 'claude',
    allowedOutputs: ['post_review'],
    limits: { timeoutSec: 60 },
  }
  const context: DriverRunContext = {
    job,
    trustTier: job.trustTier,
    round: 1,
    systemPrompt: '',
    userPrompt: job.prompt,
    sandbox: { workspaceDir: tmpdir(), agentConfigDir: tmpdir(), guardScriptPath: '/guard.mjs', guardNodePath: process.execPath, mcps: {} },
    signal: new AbortController().signal,
    onEvent: () => {},
  }
  await createClaudeDriver({
    env: { PATH: '/nowhere' },
    checkGuard: async () => guard === 'works' ? ok(undefined) : err({ _tag: 'Configuration', message: 'The guard did not run.' }),
    spawn: ((_command: string, args: string[]) => {
      starts.push(args)
      return spawn(process.execPath, ['--version'])
    }) as typeof spawn,
  }).run(context)
  return starts
}

const proofs: Record<string, () => Promise<void> | void> = {
  'A review posts nothing to GitHub until you add --post.': async () => {
    expect((await reviewPullRequest()).posted).toEqual([])
    expect((await reviewPullRequest({ post: true })).posted).toHaveLength(1)
  },
  'A review does not post if someone pushes while it runs.': async () => {
    const { review, posted } = await reviewPullRequest({ post: true, movesTo: 'c'.repeat(40) })
    expect(review._tag).toBe('Err')
    expect(posted).toEqual([])
  },
  'An incomplete review never says Ready.': async () => {
    const complete = await reviewPullRequest({ files: { 'README.md': 'new' } })
    expect(complete.review).toMatchObject({ value: { verdict: 'ready' } })
    const incomplete = await reviewPullRequest({ files: { 'README.md': 'new', 'docs/app.keystore': SECRET } })
    expect(incomplete.review).toMatchObject({ value: { verdict: 'review', riskFlag: { label: 'incomplete diff' } } })
  },
  'A pull request cannot change the rules for its own review.': async () => {
    const { sent } = await reviewPullRequest({ files: { 'AGENTS.md': 'new' } })
    expect(sent).toContain('RULE FROM THE BASE BRANCH')
    expect(sent).not.toContain('RULE FROM THE PULL REQUEST')
  },
  'Files that usually hold secrets, such as .env and private keys, never reach the model.': async () => {
    const { sent } = await reviewPullRequest({ files: { 'src/a.ts': 'visible-change', '.env': SECRET, 'deploy/id_ed25519': SECRET, 'cert.pem': SECRET } })
    expect(sent).toContain('visible-change')
    expect(sent).not.toContain(SECRET)
  },
  'Claude can read, search and list files. It gets no shell, no editing and no web access.': async () => {
    const [args] = await startClaude('works')
    expect(args?.[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob')
    expect(args?.[args.indexOf('--disallowedTools') + 1]?.split(',')).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch']))
  },
  'Your Claude login reviews only your own changes, and never a fork.': () => {
    const login = (authorId: number, fork: boolean) => decideProviderAccess({
      change: { _tag: 'PullRequest', fork, publicRepo: false, author: { id: authorId, login: 'someone', bot: false } },
      person: { id: 1, mineIds: [], mineOnPublicRepos: false, allowKeyFor: ['teammates', 'bots', 'forks'], profilePath: 'profile.yaml' },
      machine: { sandbox: 'bwrap', ci: false, root: false },
    }).planLogin._tag
    expect(login(1, false)).toBe('Allowed')
    expect(login(2, false)).toBe('Refused')
    expect(login(1, true)).toBe('Refused')
  },
  'If the guard that hides your login fails its check, Claude does not start.': async () => {
    expect(await startClaude('works')).toHaveLength(1)
    expect(await startClaude('fails')).toEqual([])
  },
  'Only your machine can open the files that GitHub Actions encrypts for it.': () => {
    const yours = generateE2eeKeyPair()
    const sealed = sealBytes(Buffer.from('source code'), yours.publicKey, 'job')
    if (sealed._tag === 'Err')
      throw new Error(sealed.error.message)
    expect(JSON.stringify(sealed.value)).not.toContain('source code')
    expect(openBytes(sealed.value, generateE2eeKeyPair().privateKey, 'job')._tag).toBe('Err')
    expect(openBytes(sealed.value, yours.privateKey, 'job')._tag).toBe('Ok')
  },
}

it('proves every line that the security page says we test', () => {
  const page = readFileSync(join(import.meta.dirname, '../website/content/security.md'), 'utf8')
  const tested = page.split(/^## /m).find(section => section.startsWith('We test')) ?? ''
  expect([...tested.matchAll(/^- (.+)$/gm)].map(match => match[1])).toEqual(Object.keys(proofs))
})

it.each(Object.entries(proofs))('%s', async (_line, prove) => {
  await prove()
})
