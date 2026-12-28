import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import type { FakeGitHub, Files } from './fixtures/fake-github.ts'
import { Buffer } from 'node:buffer'
import { spawn } from 'node:child_process'
import { readFileSync, readlinkSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { generateE2eeKeyPair, openBytes, sealBytes } from '../src/crypto.ts'
import { prepareCodexLogin } from '../src/drivers/codex-login.ts'
import { createClaudeDriver } from '../src/drivers/index.ts'
import { runLocalReview } from '../src/index.ts'
import { decideProviderAccess } from '../src/trust.ts'
import { err, ok } from '../src/types.ts'
import { fakeGitHub } from './fixtures/fake-github.ts'

const HEAD = 'b'.repeat(40)
const SECRET = 'do-not-send-this-value'
const PATCH = '.pulld-diff.patch'
const cleanups: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0))
    await cleanup()
})

/** Reviews one pull request with a stand-in for the AI agent. GitHub is a stand-in too, and it keeps each comment. */
async function reviewPullRequest(options: { post?: boolean, change?: Files, whileItRuns?: (github: FakeGitHub) => Promise<void> } = {}) {
  const github = await fakeGitHub({ 'README.md': 'old\n', 'AGENTS.md': 'RULE FROM THE BASE BRANCH\n' }, options.change ?? { 'README.md': 'new\n' })
  cleanups.push(github.remove)
  /** Each file that the agent can open, by its path. */
  const files: Files = {}
  let prompt = ''
  const review = await runLocalReview({
    prNumber: 7,
    preset: 'rapid',
    cwd: github.checkout,
    env: github.env,
    bwrapAvailable: true,
    ...(options.post ? { post: true } : {}),
    drivers: [{
      id: 'claude',
      probe: async () => ({ kind: 'claude', id: 'claude', ready: true }),
      run: async ({ sandbox, systemPrompt, userPrompt }) => {
        prompt = `${systemPrompt}\n${userPrompt}`
        for (const entry of await readdir(sandbox.workspaceDir, { recursive: true, withFileTypes: true })) {
          const path = join(entry.parentPath, entry.name)
          if (entry.isFile())
            files[relative(sandbox.workspaceDir, path)] = await readFile(path, 'utf8')
        }
        await options.whileItRuns?.(github)
        return ok({ finalText: '', proposals: [{ type: 'post_review', prNumber: 7, event: 'APPROVE', body: '', comments: [], findings: [], worth: 3, value: 80, visionFit: 'Aligned', scopeFit: 'Focused' }] })
      },
      resume: async () => err({ _tag: 'Permanent', message: 'unused' }),
    }],
  })
  if (review._tag === 'Err')
    throw new Error(review.error.message)
  return { review: review.value, posted: await github.comments(), files, prompt }
}

/** A stand-in for Codex. `sees` is what a test command inside its sandbox finds. */
async function checkCodexSandbox(sees: string[]) {
  const home = await mkdtemp(join(tmpdir(), 'pulld-statement-'))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const binary = join(home, 'codex')
  await writeFile(binary, `#!/bin/sh
case "$*" in
  --version) echo "codex-cli 0.180.0" ;;
  *"echo started"*) echo started; read -r _ ;;
  *) printf '%s\\n' ${sees.join(' ')} ;;
esac
`, { mode: 0o755 })
  return prepareCodexLogin({ binary, env: { HOME: home, PATH: '/usr/bin:/bin' } }, home)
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
    const { review, posted } = await reviewPullRequest({ post: true, whileItRuns: async (github) => {
      const sha = await github.commit({ 'README.md': 'newer\n' }, 'docs: push again')
      await github.openPullRequest(sha)
    } })
    expect(review.postError).toBeTruthy()
    expect(posted).toEqual([])
  },
  'An incomplete review never says Ready.': async () => {
    const complete = await reviewPullRequest()
    expect(complete.review.verdict).toBe('ready')
    const incomplete = await reviewPullRequest({ change: { 'README.md': 'new\n', 'docs/app.keystore': SECRET } })
    expect(incomplete.review).toMatchObject({ verdict: 'review', riskFlag: { label: 'incomplete diff' } })
  },
  'A pull request cannot change the rules for its own review.': async () => {
    const { files, prompt } = await reviewPullRequest({ change: { 'AGENTS.md': 'RULE FROM THE PULL REQUEST\n', 'src/CLAUDE.md': 'RULE FROM THE PULL REQUEST\n' } })
    expect(prompt).toContain('RULE FROM THE BASE BRANCH')
    expect(files['AGENTS.md']).toContain('RULE FROM THE BASE BRANCH')
    // The patch shows the change, so that a person hears about it. Nothing else may hold the new rule.
    expect(files[PATCH]).toContain('RULE FROM THE PULL REQUEST')
    expect([prompt, ...Object.entries(files).filter(([path]) => path !== PATCH).flat()].join('\n')).not.toContain('RULE FROM THE PULL REQUEST')
  },
  'Files that usually hold secrets, such as .env and private keys, never reach the model.': async () => {
    const { files, prompt } = await reviewPullRequest({ change: { 'src/a.ts': 'visible-change\n', '.env': SECRET, 'deploy/id_ed25519': SECRET, 'cert.pem': SECRET } })
    expect(files['src/a.ts']).toContain('visible-change')
    expect(files[PATCH]).toContain('visible-change')
    expect(`${prompt}${JSON.stringify(files)}`).not.toContain(SECRET)
  },
  'Claude can read, search and list files. It gets no shell, no editing and no web access.': async () => {
    const [args] = await startClaude('works')
    expect(args?.[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob')
    expect(args?.[args.indexOf('--disallowedTools') + 1]?.split(',')).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch']))
  },
  'Your Claude or ChatGPT login reviews only your own changes, and never a fork.': () => {
    const logins = (authorId: number, fork: boolean) => {
      const { planLogin, chatGptLogin } = decideProviderAccess({
        change: { _tag: 'PullRequest', fork, publicRepo: false, author: { id: authorId, login: 'someone', bot: false } },
        person: { id: 1, mineIds: [], mineOnPublicRepos: false, allowKeyFor: ['teammates', 'bots', 'forks'], profilePath: 'profile.yaml' },
        machine: { sandbox: 'bwrap', ci: false, root: false },
      })
      return [planLogin._tag, chatGptLogin._tag]
    }
    expect(logins(1, false)).toEqual(['Allowed', 'Allowed'])
    expect(logins(2, false)).toEqual(['Refused', 'Refused'])
    expect(logins(1, true)).toEqual(['Refused', 'Refused'])
  },
  'If the guard that hides your login fails its check, Claude does not start.': async () => {
    expect(await startClaude('works')).toHaveLength(1)
    expect(await startClaude('fails')).toEqual([])
  },
  'If a test command in the Codex sandbox can see your login or use your network, Codex does not start.': async () => {
    // A ChatGPT login works only on Linux.
    if (process.platform !== 'linux')
      return
    const yours = readlinkSync('/proc/self/ns/net')
    expect((await checkCodexSandbox(['workspace', 'net:[1]']))._tag).toBe('Ok')
    expect(await checkCodexSandbox(['workspace', 'private', 'net:[1]'])).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('could read your login') } })
    expect(await checkCodexSandbox(['workspace', yours])).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('could use your network') } })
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
