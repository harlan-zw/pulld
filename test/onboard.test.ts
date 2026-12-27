import type { OnboardExecFn, OnboardRepoResult } from '../src/onboard.ts'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { data, Evaluator, Lexer, Parser } from '@actions/expressions'
import { afterEach, describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { runActionFromEnv } from '../src/action.ts'
import { runCli } from '../src/cli.ts'
import { generateE2eeKeyPair, loadOrCreateE2eeKeyPair, resolveDefaultE2eeKeyPath } from '../src/crypto.ts'
import {
  buildMonitorsWorkflowTemplate,
  buildWorkflowTemplate,
  BUILTIN_ONBOARD_MONITORS,
  runOnboardRepo,
} from '../src/onboard.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('repository reviews', () => {
  it('skips bot pull requests before allocating a runner, even when a person pushes', async () => {
    const file = async (path: string) => parseYaml(await readFile(join(REPO_ROOT, path), 'utf8')).jobs
    const plan = await runOnboardRepo({
      repo: 'alice/demo',
      relayUrl: 'https://relay.pulld.dev',
      reviewOnly: true,
      publicKey: generateE2eeKeyPair().publicKey,
      dryRun: true,
    })
    if (plan._tag === 'Err')
      throw new Error(plan.error.message)
    const jobs = {
      shared: (await file('.github/workflows/pulld.yml')).pulld,
      caller: (await file('.github/workflows/pulld-review.yml')).review,
      publisher: (await file('.github/workflows/pulld-commands.yml')).base,
      standard: parseYaml(buildWorkflowTemplate()).jobs.pulld,
      reviewOnly: parseYaml(plan.value.plannedFiles[0]!.content).jobs.pulld,
      example: (await file('examples/workflows/pulld.yml')).pulld,
      reviewExample: (await file('examples/workflows/pulld-review.yml')).review,
    }
    for (const [name, job] of Object.entries(jobs)) {
      const expression = new Parser(new Lexer(job.if).lex().tokens, ['github', 'inputs', 'vars'], []).parse()
      const runs = (user: { login: string, type?: string }, sender = { type: 'User' }) => {
        const pull = { user, draft: false, head: { repo: { full_name: 'alice/demo' } }, base: { ref: 'main' } }
        const context = {
          github: { repository: 'alice/demo', event_name: name === 'publisher' ? 'pull_request_target' : 'pull_request', event: { action: 'synchronize', sender, pull_request: pull } },
          inputs: {},
          vars: { PULLD_RELAY_URL: 'https://relay.pulld.dev', PULLD_REVIEW_APP_ID: name === 'publisher' ? '123' : '' },
        }
        return new Evaluator(expression, JSON.parse(JSON.stringify(context), data.reviver)).evaluate().coerceString()
      }
      expect.soft(runs({ login: 'automation', type: 'Bot' }), name).toBe('false')
      expect.soft(runs({ login: 'dependabot[bot]' }), name).toBe('false')
      expect.soft(runs({ login: 'alice', type: 'User' }, { type: 'Bot' }), name).toBe('true')
    }
  })

  it('separates pull request code from the App publisher', async () => {
    const load = async (file: string) => parseYaml(await readFile(join(REPO_ROOT, '.github', 'workflows', file), 'utf8'))
    const automation = await load('pulld-review.yml')
    const publisher = await load('pulld-commands.yml')
    expect(automation.jobs.review.secrets).toEqual({ PULLD_LICENSE_KEY: `\${{ secrets.PULLD_LICENSE_KEY }}` })
    expect(publisher.on).toEqual({
      pull_request_target: {
        branches: ['main'],
        types: expect.arrayContaining(['opened', 'synchronize', 'reopened', 'ready_for_review', 'labeled']),
      },
    })
    expect(publisher.permissions.contents).toBe('read')
    expect(publisher.jobs.pulld.environment).toBe('pulld-review')
    const actions = publisher.jobs.pulld.steps.filter((step: { uses?: string }) => step.uses)
    expect(actions).toEqual([expect.objectContaining({
      uses: expect.stringMatching(/^actions\/checkout@[a-f0-9]{40}$/),
      if: 'github.event.pull_request.head.repo.full_name == github.repository',
      with: {
        'ref': `\${{ github.event.pull_request.base.sha }}`,
        'fetch-depth': 0,
        'persist-credentials': false,
      },
    }), expect.objectContaining({
      uses: 'harlan-zw/pulld@v0',
      with: expect.objectContaining({
        'trust-tier': 'untrusted',
        'skip-snapshot': `\${{ steps.context.outputs.file == \'\' }}`,
        'context-file': `\${{ steps.context.outputs.file }}`,
        'allowed-outputs': 'post_review',
        'app-private-key': `\${{ secrets.PULLD_REVIEW_APP_PRIVATE_KEY }}`,
      }),
    })])
  })

  it('skips the review when main moved after the last push, without a red or green review check', async () => {
    const { jobs } = parseYaml(await readFile(join(REPO_ROOT, '.github/workflows/pulld-commands.yml'), 'utf8'))
    // A skipped job is grey, so nobody can take it for a finished review.
    expect(jobs.pulld).toMatchObject({ needs: 'base', if: 'needs.base.outputs.current == \'true\'' })
    expect(jobs.base.permissions).toEqual({ contents: 'read' })
    expect(jobs.base.environment).toBeUndefined()
    const [step, ...others] = jobs.base.steps
    expect(others).toEqual([])

    const dir = await mkdtemp(join(tmpdir(), 'pulld-moved-main-'))
    tempDirs.push(dir)
    const [output, summary] = [join(dir, 'output'), join(dir, 'summary')]
    const compare = async (gh: string, headRepo = 'acme/app') => {
      await writeFile(join(dir, 'gh'), `#!/bin/sh\n${gh}\n`, { mode: 0o755 })
      await Promise.all([writeFile(output, ''), writeFile(summary, '')])
      const { status, stdout } = spawnSync('bash', ['-c', step.run], {
        cwd: dir,
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: 'acme/app', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, BASE_SHA: 'a'.repeat(40), HEAD_REPO: headRepo },
        encoding: 'utf8',
      })
      return { status, stdout, output: await readFile(output, 'utf8'), summary: await readFile(summary, 'utf8') }
    }
    const reviews = { status: 0, stdout: '', output: 'current=true\n', summary: '' }
    expect(await compare(`echo ${'a'.repeat(40)}`)).toEqual(reviews)
    const words = 'Not reviewed. Main moved after the last push. Push again to get a review.'
    expect(await compare(`echo ${'b'.repeat(40)}`)).toEqual({ status: 0, stdout: `::notice title=Not reviewed::${words}\n`, output: '', summary: `### Not reviewed\n\n${words}\n` })
    // The review of a fork reads no files of the base.
    expect(await compare(`echo ${'b'.repeat(40)}`, 'someone/app')).toEqual(reviews)
    const unread = await compare('exit 1')
    expect(unread.status).not.toBe(0)
    expect(unread.output).toBe('')
  })

  it('ships base files with the pinned patch and refuses a changed checkout', async () => {
    const workflow = parseYaml(await readFile(join(REPO_ROOT, '.github/workflows/pulld-commands.yml'), 'utf8'))
    const context = workflow.jobs.pulld.steps.find((step: { id?: string }) => step.id === 'context')
    expect(context?.if).toBe('github.event.pull_request.head.repo.full_name == github.repository')

    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-context-'))
    tempDirs.push(dir)
    const cwd = join(dir, 'checkout')
    await mkdir(cwd)
    const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.com')
    await writeFile(join(cwd, 'price.ts'), 'export const price = 10\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    const base = git('rev-parse', 'HEAD')
    git('update-ref', 'refs/remotes/origin/main', base)
    git('checkout', '-qb', 'feature')
    await writeFile(join(cwd, 'price.ts'), 'export const price = 15\n')
    git('commit', '-qam', 'change')
    const head = git('rev-parse', 'HEAD')
    const output = join(dir, 'output')
    const summary = join(dir, 'summary')
    const prepare = (headSha = head) => spawnSync('bash', ['-c', context.run], {
      cwd,
      env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary, RUNNER_TEMP: dir, BASE_SHA: base, HEAD_SHA: headSha },
      encoding: 'utf8',
    })
    const refuses = async (reason: RegExp, sha = head) => {
      await writeFile(summary, '')
      const result = prepare(sha)
      expect(result.status).toBe(1)
      expect(result.stdout).toContain('::error::')
      expect(result.stdout).toMatch(reason)
      expect(await readFile(summary, 'utf8')).toMatch(reason)
      expect(existsSync(output)).toBe(false)
    }
    await refuses(/checkout/i)
    git('checkout', '-q', '--detach', base)
    git('update-ref', 'refs/remotes/origin/main', head)
    await refuses(/push again/i)
    const message = await readFile(summary, 'utf8')
    expect(message).toContain(base)
    expect(message).toContain(head)
    git('update-ref', '-d', 'refs/remotes/origin/main')
    await refuses(/missing.*origin\/main/i)
    git('update-ref', 'refs/remotes/origin/main', base)
    await refuses(/common ancestor/i, git('commit-tree', 'HEAD^{tree}', '-m', 'unrelated'))
    expect(prepare().status).toBe(0)
    const file = (await readFile(output, 'utf8')).trim().replace(/^file=/, '')
    const archive = join(dir, 'review.tar.gz')
    const result = await runActionFromEnv({
      GITHUB_WORKSPACE: cwd,
      GITHUB_EVENT_NAME: 'pull_request_target',
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_BASE_REF: 'main',
      INPUT_CONTEXT_FILE: file,
      INPUT_RELAY_URL: 'https://relay.example.test',
      INPUT_TRUST_TIER: 'untrusted',
      INPUT_ALLOWED_OUTPUTS: 'post_review',
    }, {
      eventPayload: {
        action: 'opened',
        number: 42,
        pull_request: { number: 42, head: { sha: head, repo: { full_name: 'harlan-zw/pulld' } }, base: { ref: 'main', sha: base } },
      },
      relayToken: 'fixture',
      dryRun: true,
      postWorkingComment: false,
      onLog: () => {},
      fetch: async (_, init) => {
        if (init?.method === 'PUT' && init.body instanceof Uint8Array) {
          await writeFile(archive, init.body)
          return Response.json({ ok: true })
        }
        return Response.json({ message: 'offline' }, { status: 503 })
      },
    })
    expect(result._tag).toBe('Ok')
    const read = (path: string) => execFileSync('tar', ['-xOzf', archive, `./${path}`], { encoding: 'utf8' })
    expect(read('price.ts')).toBe('export const price = 10\n')
    expect(read('.pulld-diff.patch')).toContain('+export const price = 15')
    expect(JSON.parse(read('.pulld-context.json'))).toMatchObject({ baseSha: base, headSha: head, workspaceRevision: 'base' })
  })
})

describe('review-only onboarding', () => {
  const repo = 'alice/demo'
  const relayUrl = 'https://relay.pulld.dev'
  const options = { repo, relayUrl, reviewOnly: true, publicKey: generateE2eeKeyPair().publicKey }

  it('rejects contradictory init flags without writing a workflow', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-init-'))
    tempDirs.push(dir)
    const code = await runCli(['init', '--profile-only', '--with-workflow'], {
      cwd: dir,
      env: { XDG_CONFIG_HOME: dir },
      drivers: [],
      stdout: () => {},
      stderr: () => {},
    })
    expect(code).toBe(1)
    expect(existsSync(join(dir, '.github'))).toBe(false)
  })

  it('refuses to reconfigure an existing different workflow without explicit replacement', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-existing-'))
    tempDirs.push(dir)
    await mkdir(join(dir, '.github', 'workflows'), { recursive: true })
    await writeFile(join(dir, '.github', 'workflows', 'pulld.yml'), 'name: Existing')
    const calls: string[] = []
    const result = await runOnboardRepo({
      ...options,
      dir,
      exec: async (_, args) => {
        calls.push(args[0]!)
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('--force') } })
    expect(calls).toEqual([])
  })

  it('previews one encrypted review workflow from a login without contacting GitHub', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-preview-'))
    tempDirs.push(dir)
    const env = { XDG_CONFIG_HOME: dir }
    const login = await loadOrCreateE2eeKeyPair(resolveDefaultE2eeKeyPath(env))
    if (login._tag === 'Err')
      throw new Error(login.error.message)
    const output: string[] = []
    const code = await runCli(['onboard', repo, '--review-only', '--dry-run', '--dir', '.', '--json'], {
      env,
      cwd: dir,
      stdout: chunk => output.push(chunk),
      stderr: chunk => output.push(chunk),
      exec: async () => { throw new Error('Unexpected GitHub call') },
    })
    expect(code, output.join('')).toBe(0)
    expect(output.join('')).not.toContain(login.value.keyPair.privateKey)
    const plan = JSON.parse(output.join('')) as OnboardRepoResult
    expect(plan.variables).toEqual(expect.arrayContaining([
      { name: 'PULLD_PUBLIC_KEY', value: login.value.keyPair.publicKey },
      { name: 'PULLD_RELAY_URL', value: relayUrl },
    ]))
    expect(plan.secrets).toEqual([])
    expect(plan.plannedFiles.map(file => file.relativePath)).toEqual([join('.github', 'workflows', 'pulld.yml')])
    expect(existsSync(join(dir, '.github'))).toBe(false)
    const workflow = parseYaml(plan.plannedFiles[0]!.content)
    expect(workflow.name).toBe('Pull requests')
    expect(workflow.jobs.pulld.name ?? 'pulld').toBe('pulld')
    expect(plan.plannedFiles[0]!.content).not.toContain('PRIVATE_KEY')
    expect(workflow.on).toEqual({ pull_request: { types: ['opened', 'synchronize', 'reopened', 'ready_for_review'] } })
    expect(workflow.permissions.contents).toBe('read')
    expect(workflow.permissions.issues).toBeUndefined()
    expect(workflow.jobs.pulld.if).toContain('github.event.pull_request.head.repo.full_name == github.repository')
    expect(workflow.jobs.pulld.if).toContain('!github.event.pull_request.draft')
    expect(workflow.jobs.pulld.steps).toContainEqual(expect.objectContaining({
      uses: 'harlan-zw/pulld@v0',
      with: expect.objectContaining({
        'trust-tier': 'untrusted',
        'allowed-outputs': 'post_review',
        'relay-url': `\${{ vars.PULLD_RELAY_URL }}`,
        'encryption-public-key': `\${{ vars.PULLD_PUBLIC_KEY }}`,
        'license-key': `\${{ secrets.PULLD_LICENSE_KEY }}`,
      }),
    }))
  })

  it('sets both variables before writing the workflow with an explicit public key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-apply-'))
    tempDirs.push(dir)
    const calls: string[][] = []
    const output: string[] = []
    const code = await runCli(['onboard', repo, '--review-only', '--public-key', options.publicKey, '--dir', dir], {
      env: { XDG_CONFIG_HOME: dir },
      stdout: chunk => output.push(chunk),
      stderr: chunk => output.push(chunk),
      exec: async (command, args) => {
        calls.push([command, ...args])
        return { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: 'Alice/demo', visibility: 'PUBLIC', isInOrganization: false }), stderr: '' }
      },
    })
    expect(code, output.join('')).toBe(0)
    expect(calls.slice(1)).toEqual([
      ['gh', 'variable', 'set', 'PULLD_PUBLIC_KEY', '--body', options.publicKey, '-R', repo],
      ['gh', 'variable', 'set', 'PULLD_RELAY_URL', '--body', relayUrl, '-R', repo],
    ])
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld.yml'))).toBe(true)
    expect(output.join('')).toMatch(/commit/i)
  })

  it.each([
    { isInOrganization: true, visibility: 'PUBLIC', nameWithOwner: repo },
    { isInOrganization: false, visibility: 'PRIVATE', nameWithOwner: repo },
    { isInOrganization: false, visibility: 'PUBLIC', nameWithOwner: 'bob/demo' },
    {},
  ])('leaves GitHub untouched if public relay routing cannot be established for %j', async (metadata) => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-unsupported-'))
    tempDirs.push(dir)
    const calls: string[] = []
    const result = await runOnboardRepo({
      ...options,
      dir,
      exec: async (_, args) => {
        calls.push(args[0]!)
        return { exitCode: 0, stdout: JSON.stringify(metadata), stderr: '' }
      },
    })
    expect(result._tag).toBe('Err')
    expect(calls).toEqual(['repo'])
    expect(existsSync(join(dir, '.github'))).toBe(false)
  })

  it.each([
    { monitors: ['ci-review'] },
    { githubTokenFile: 'token' },
    { varsOnly: true },
    { forkCommands: true },
    { publicKey: 'invalid' },
  ])('rejects incompatible review options before setup for %j', async (override) => {
    const result = await runOnboardRepo({ ...options, ...override, dryRun: true })
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
  })

  it('requires a prior login or an explicit public key and never creates keys during preview', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-no-login-'))
    tempDirs.push(dir)
    const env = { XDG_CONFIG_HOME: dir }
    const result = await runOnboardRepo({ repo, relayUrl, reviewOnly: true, dryRun: true, env })
    expect(result).toMatchObject({ _tag: 'Err', error: { message: expect.stringMatching(/login.*--public-key/) } })
    expect(existsSync(resolveDefaultE2eeKeyPath(env))).toBe(false)
  })

  it('rejects a non-directory target before updating repository variables', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-review-target-'))
    tempDirs.push(dir)
    await writeFile(join(dir, '.github'), 'file')
    const calls: string[] = []
    const result = await runOnboardRepo({
      ...options,
      dir,
      exec: async (_, args) => {
        calls.push(args[0]!)
        return { exitCode: 0, stdout: JSON.stringify({ nameWithOwner: repo, visibility: 'PUBLIC', isInOrganization: false }), stderr: '' }
      },
    })
    expect(result).toMatchObject({ _tag: 'Err', error: { _tag: 'Configuration' } })
    expect(calls).toEqual([])
  })
})

describe('buildMonitorsWorkflowTemplate and runOnboardRepo --monitors', () => {
  it('builds valid pulld-monitors.yml YAML with per-monitor jobs, crons, dispatch, explicit secrets, and optional pool', () => {
    const yamlText = buildMonitorsWorkflowTemplate(['ci-review', 'dependency-updates', 'eval-review'], {
      pool: 'prod-monitors',
    })
    expect(yamlText).not.toContain('secrets: inherit')
    expect(yamlText).not.toContain('matrix.')

    const parsed = parseYaml(yamlText) as {
      name?: string
      on?: {
        schedule?: Array<{ cron: string }>
        workflow_dispatch?: { inputs?: { monitor?: { options?: string[], default?: string } } }
      }
      jobs?: Record<string, {
        if?: string
        uses?: string
        with?: Record<string, string>
        secrets?: Record<string, string>
      }>
    }

    expect(parsed.name).toBe('Pulld Monitors')
    expect(parsed.on?.schedule?.map(entry => entry.cron)).toEqual(['0 7 * * *', '0 9 * * 1'])
    expect(parsed.on?.workflow_dispatch?.inputs?.monitor?.default).toBe('all')
    expect(parsed.on?.workflow_dispatch?.inputs?.monitor?.options).toEqual([
      'all',
      'ci-review',
      'dependency-updates',
      'eval-review',
    ])
    expect(Object.keys(parsed.jobs ?? {})).toEqual([
      'ci-review',
      'dependency-updates',
      'eval-review',
    ])
    for (const monitor of ['ci-review', 'dependency-updates', 'eval-review']) {
      const job = parsed.jobs?.[monitor]
      expect(job?.uses).toBe('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
      expect(job?.if).not.toContain('matrix.')
      expect(job?.if).toContain(`inputs.monitor == '${monitor}'`)
      expect(job?.with).toEqual({
        monitor,
        pool: 'prod-monitors',
        verify: 'pnpm test',
      })
      expect(job?.secrets).toEqual({
        'app-private-key': `\${{ secrets.PULLD_APP_PRIVATE_KEY }}`,
        'github-token': `\${{ secrets.PULLD_GITHUB_TOKEN }}`,
      })
    }
    expect(parsed.jobs?.['ci-review']?.if).toContain(`github.event.schedule == '0 7 * * *'`)
    expect(parsed.jobs?.['dependency-updates']?.if).toContain(`github.event.schedule == '0 9 * * 1'`)

    // Daily-only and weekly-only schedules emit only their relevant cron
    const dailyOnly = parseYaml(buildMonitorsWorkflowTemplate(['ci-review'])) as {
      on?: { schedule?: Array<{ cron: string }> }
    }
    expect(dailyOnly.on?.schedule?.map(entry => entry.cron)).toEqual(['0 7 * * *'])

    const weeklyOnly = parseYaml(buildMonitorsWorkflowTemplate(['dependency-updates', 'security-audit'])) as {
      on?: { schedule?: Array<{ cron: string }> }
      jobs?: Record<string, { with?: Record<string, string> }>
    }
    expect(weeklyOnly.on?.schedule?.map(entry => entry.cron)).toEqual(['0 9 * * 1'])
    expect(weeklyOnly.jobs?.['dependency-updates']?.with?.pool).toBeUndefined()
    expect(weeklyOnly.jobs?.['security-audit']?.with?.monitor).toBe('security-audit')
  })

  it('rejects empty monitors, unsupported monitor names, and invalid pool names', () => {
    expect(() => buildMonitorsWorkflowTemplate([])).toThrow(/At least one monitor/i)
    expect(() => buildMonitorsWorkflowTemplate(['sentry'])).toThrow(/Unsupported monitor/i)
    expect(() => buildMonitorsWorkflowTemplate(['ci-review'], { pool: 'bad pool!' })).toThrow(/Invalid pool/i)
    expect(BUILTIN_ONBOARD_MONITORS).toEqual([
      'ci-review',
      'dependency-updates',
      'eval-review',
      'security-audit',
    ])
  })

  it('plans and writes pulld-monitors.yml via runOnboardRepo respecting dryRun, force, and varsOnly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-onboard-monitors-'))
    tempDirs.push(dir)

    const mockExec: OnboardExecFn = async () => ({ exitCode: 0, stdout: '', stderr: '' })

    // 1. Rejects unsupported monitor
    const invalidRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review', 'unknown-monitor'],
      dryRun: true,
    })
    expect(invalidRes._tag).toBe('Err')

    // 2. Dry run plans pulld-monitors.yml without writing files
    const dryRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review', 'dependency-updates'],
      dir,
      dryRun: true,
    })
    expect(dryRes._tag).toBe('Ok')
    if (dryRes._tag === 'Ok') {
      expect(dryRes.value.plannedFiles.map(f => f.relativePath)).toEqual([
        join('.github', 'workflows', 'pulld.yml'),
        join('.github', 'workflows', 'pulld-monitors.yml'),
        '.pulld.yaml',
      ])
    }
    expect(existsSync(join(dir, '.github', 'workflows', 'pulld-monitors.yml'))).toBe(false)

    // 3. Apply writes pulld-monitors.yml cleanly
    const applyRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review', 'dependency-updates', 'security-audit'],
      dir,
      exec: mockExec,
    })
    expect(applyRes._tag).toBe('Ok')
    const monitorsPath = join(dir, '.github', 'workflows', 'pulld-monitors.yml')
    expect(existsSync(monitorsPath)).toBe(true)
    const written = await readFile(monitorsPath, 'utf8')
    expect(written).toContain('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
    expect(written).toContain('security-audit')

    // 4. Respects skip-if-exists and --force
    await writeFile(monitorsPath, '# custom\n', 'utf8')
    const skipRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review'],
      dir,
      exec: mockExec,
    })
    expect(skipRes._tag).toBe('Ok')
    if (skipRes._tag === 'Ok')
      expect(skipRes.value.skippedFiles).toContain(monitorsPath)
    expect(await readFile(monitorsPath, 'utf8')).toBe('# custom\n')

    const forceRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review'],
      dir,
      force: true,
      exec: mockExec,
    })
    expect(forceRes._tag).toBe('Ok')
    if (forceRes._tag === 'Ok')
      expect(forceRes.value.writtenFiles).toContain(monitorsPath)
    expect(await readFile(monitorsPath, 'utf8')).toContain('harlan-zw/pulld/.github/workflows/monitors.yml@v0')

    // 5. Respects varsOnly (plans zero files)
    const varsOnlyRes = await runOnboardRepo({
      repo: 'harlan-zw/pulld',
      relayUrl: 'https://pulld-relay.example.workers.dev',
      monitors: ['ci-review'],
      varsOnly: true,
      dir,
      exec: mockExec,
    })
    expect(varsOnlyRes._tag).toBe('Ok')
    if (varsOnlyRes._tag === 'Ok') {
      expect(varsOnlyRes.value.plannedFiles).toEqual([])
      expect(varsOnlyRes.value.writtenFiles).toEqual([])
    }
  })

  it('parses --monitors CSV in pulld onboard CLI and rejects invalid monitor flags', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pulld-cli-monitors-'))
    tempDirs.push(dir)

    const badErr: string[] = []
    expect(await runCli([
      'onboard',
      'harlan-zw/pulld',
      '--relay-url',
      'https://pulld-relay.example.workers.dev',
      '--monitors',
      'ci-review,not-a-monitor',
      '--dry-run',
    ], {
      stdout: () => {},
      stderr: chunk => badErr.push(chunk),
    })).toBe(1)
    expect(badErr.join('')).toContain('Unsupported monitor')

    const emptyErr: string[] = []
    expect(await runCli([
      'onboard',
      'harlan-zw/pulld',
      '--relay-url',
      'https://pulld-relay.example.workers.dev',
      '--monitors',
      ' , ',
      '--dry-run',
    ], {
      stdout: () => {},
      stderr: chunk => emptyErr.push(chunk),
    })).toBe(1)
    expect(emptyErr.join('')).toContain('--monitors requires at least one monitor')

    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli([
      'onboard',
      'harlan-zw/pulld',
      '--relay-url',
      'https://pulld-relay.example.workers.dev',
      '--monitors',
      'ci-review,dependency-updates,eval-review',
      '--dir',
      dir,
      '--dry-run',
      '--json',
    ], {
      stdout: chunk => stdout.push(chunk),
      stderr: chunk => stderr.push(chunk),
    })
    expect(code).toBe(0)
    expect(stderr.join('')).toBe('')
    const parsed = JSON.parse(stdout.join('')) as OnboardRepoResult
    expect(parsed.plannedFiles.map(f => f.relativePath)).toEqual([
      join('.github', 'workflows', 'pulld.yml'),
      join('.github', 'workflows', 'pulld-monitors.yml'),
      '.pulld.yaml',
    ])
  })
})

describe('monitors.yml and automations.yml workflow contracts', () => {
  it('validates .github/workflows/monitors.yml YAML, inputs, clean secrets, and security hardening', async () => {
    const raw = await readFile(join(REPO_ROOT, '.github', 'workflows', 'monitors.yml'), 'utf8')
    const workflow = parseYaml(raw) as {
      name?: string
      on?: {
        workflow_call?: {
          inputs?: Record<string, { default?: unknown, type?: string }>
          secrets?: Record<string, unknown>
        }
      }
      jobs?: {
        monitor?: {
          steps?: Array<{ name?: string, env?: Record<string, string>, run?: string }>
        }
      }
    }

    expect(workflow.name).toBe('Pulld Monitors')
    const inputs = workflow.on?.workflow_call?.inputs ?? {}
    for (const key of [
      'monitor',
      'script',
      'script-env',
      'collect-command',
      'tools',
      'verify',
      'max-verify-rounds',
      'prompt',
      'prompt-file',
      'agent',
      'model',
      'model-tier',
      'priority',
      'pool',
      'state-key',
      'allowed-outputs',
      'allowed-tools',
      'max-tool-calls',
      'wait-for-daemon',
      'relay-url',
      'app-id',
      'bot-name',
      'bot-email',
      'oidc-audience',
      'encryption-public-key',
      'ai-policy-url',
      'metadata-json',
    ]) {
      expect(inputs[key], `Missing input "${key}" in monitors.yml`).toBeDefined()
    }
    expect(inputs.monitor?.default).toBe('custom')

    const secrets = workflow.on?.workflow_call?.secrets ?? {}
    expect(Object.keys(secrets).sort()).toEqual([
      'app-private-key',
      'collect-secrets',
      'github-token',
      'tool-secrets',
    ])

    const steps = workflow.jobs?.monitor?.steps ?? []
    const runtimeStep = steps.find(s => s.name === 'Checkout Pulld runtime at pinned workflow SHA')
    expect(runtimeStep?.run).toContain('sha256sum')

    const prepareStep = steps.find(s => s.name === 'Prepare monitor context and defaults')
    expect(prepareStep?.run).toContain('pr-list,deps-outdated,package-release-notes')
    expect(prepareStep?.run).not.toContain('security-audit)')

    const bwrapStep = steps.find(s => s.name === 'Ensure bubblewrap for isolated monitor and verify')
    expect(bwrapStep?.run).toContain('bwrap --unshare-pid')

    // Ensure collect-secrets scrubber matches automations.yml verbatim (URL-encoded, base64url, Basic Auth, escape decoding, JSON tree scrubbing)
    const collectStep = steps.find(s => s.name === 'Collect custom monitor context')
    expect(collectStep?.run).toBeDefined()
    for (const marker of [
      'addEncodedVariants',
      'addBase64Variants',
      'toString("base64url")',
      'BASIC_AUTH_TOKEN_RE',
      'scrubAuthCredentials',
      'decodeTextEscapes',
      'scrubEscapedText',
      'scrubJsonTree',
      'scrubJsonDocument',
      'scrubStructuredLine',
      'scrubFileText(raw).text',
    ]) {
      expect(collectStep?.run, `Missing collect-secrets scrubber marker "${marker}" in monitors.yml`).toContain(marker)
    }

    const automationsRaw = await readFile(join(REPO_ROOT, '.github', 'workflows', 'automations.yml'), 'utf8')
    const automationsWorkflow = parseYaml(automationsRaw) as {
      jobs?: { automation?: { steps?: Array<{ name?: string, run?: string }> } }
    }
    const automationsCollect = automationsWorkflow.jobs?.automation?.steps?.find(s => s.name === 'Collect custom automation context')?.run ?? ''
    const extractScrubberBlock = (script: string): string => {
      const start = script.indexOf('const parsedSecrets = parseCollectSecrets(')
      const endMarker = 'return { text: joined, changed }\n  }'
      const end = script.indexOf(endMarker, start)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      return script.slice(start, end + endMarker.length)
    }
    expect(extractScrubberBlock(collectStep!.run!)).toBe(extractScrubberBlock(automationsCollect))

    const actionStep = steps.find(s => s.name === 'Run Pulld Monitor Action')
    expect(actionStep?.env?.INPUT_POOL).toBe(`\${{ inputs.pool }}`)
    expect(actionStep?.env?.INPUT_MODEL_TIER).toBe(`\${{ inputs.model-tier }}`)
    expect(actionStep?.env?.INPUT_MAX_TOOL_CALLS).toBe(`\${{ inputs.max-tool-calls }}`)
    expect(actionStep?.env?.INPUT_ENCRYPTION_PUBLIC_KEY).toBe(`\${{ inputs.encryption-public-key || vars.PULLD_PUBLIC_KEY }}`)
    expect(actionStep?.env?.INPUT_REQUIRE_BWRAP).toBe('true')
    expect(actionStep?.env?.INPUT_TOOL_SECRETS).toBe(`\${{ secrets.tool-secrets }}`)
    expect(JSON.stringify(actionStep?.env)).not.toContain('collect-secrets')
    expect(actionStep?.run).toContain('EXPECTED_BUNDLE_SHA256')
  })

  it('keeps .github/workflows/automations.yml valid with deprecation warning and package-release-notes', async () => {
    const raw = await readFile(join(REPO_ROOT, '.github', 'workflows', 'automations.yml'), 'utf8')
    const workflow = parseYaml(raw) as {
      jobs?: {
        automation?: {
          steps?: Array<{ name?: string, run?: string }>
        }
      }
    }
    const steps = workflow.jobs?.automation?.steps ?? []
    expect(steps[0]?.run).toContain('::warning::')
    expect(steps[0]?.run).toContain('monitors.yml@v0')
    const prepareStep = steps.find(s => s.name === 'Prepare automation context and routine prompt')
    expect(prepareStep?.run).toContain('package-release-notes')
  })

  it('wires encryption-public-key input and vars.PULLD_PUBLIC_KEY fallback across reusable workflows', async () => {
    const targets: Array<{ file: string, job: string, step: string }> = [
      { file: 'pulld.yml', job: 'pulld', step: 'Run Pulld Action' },
      { file: 'monitors.yml', job: 'monitor', step: 'Run Pulld Monitor Action' },
      { file: 'automations.yml', job: 'automation', step: 'Run Pulld Automation Action' },
      { file: 'run.yml', job: 'pulld', step: 'Run Pulld Action' },
      { file: 'verify-release.yml', job: 'verify-release', step: 'Run Pulld Post-Release Verification Action' },
    ]

    for (const target of targets) {
      const raw = await readFile(join(REPO_ROOT, '.github', 'workflows', target.file), 'utf8')
      const workflow = parseYaml(raw) as {
        on?: { workflow_call?: { inputs?: Record<string, { default?: unknown, type?: string }> } }
        jobs?: Record<string, { steps?: Array<{ name?: string, env?: Record<string, string> }> }>
      }
      const input = workflow.on?.workflow_call?.inputs?.['encryption-public-key']
      expect(input, `Missing encryption-public-key input in ${target.file}`).toBeDefined()
      expect(input?.type).toBe('string')
      expect(input?.default).toBe('')
      const actionStep = workflow.jobs?.[target.job]?.steps?.find(s => s.name === target.step)
      expect(actionStep?.env?.INPUT_ENCRYPTION_PUBLIC_KEY, `Missing INPUT_ENCRYPTION_PUBLIC_KEY in ${target.file}`).toBe(
        `\${{ inputs.encryption-public-key || vars.PULLD_PUBLIC_KEY }}`,
      )
    }
  })

  it('validates examples/workflows/pulld-monitors.yml YAML', async () => {
    const raw = await readFile(join(REPO_ROOT, 'examples', 'workflows', 'pulld-monitors.yml'), 'utf8')
    expect(raw).not.toContain('secrets: inherit')
    expect(raw).not.toContain('matrix.')
    const workflow = parseYaml(raw) as {
      jobs?: Record<string, { if?: string, uses?: string, with?: Record<string, string>, secrets?: Record<string, string> }>
    }
    expect(Object.keys(workflow.jobs ?? {})).toEqual([
      'ci-review',
      'dependency-updates',
      'eval-review',
      'sentry',
    ])
    expect(workflow.jobs?.['ci-review']?.uses).toBe('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
    expect(workflow.jobs?.['dependency-updates']?.uses).toBe('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
    expect(workflow.jobs?.['eval-review']?.uses).toBe('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
    expect(workflow.jobs?.sentry?.uses).toBe('harlan-zw/pulld/.github/workflows/monitors.yml@v0')
    expect(workflow.jobs?.sentry?.with?.script).toBe('examples/automations/sentry.ts')
    expect(workflow.jobs?.sentry?.secrets?.['tool-secrets']).toContain('SENTRY_AUTH_TOKEN')
  })

  it('validates INPUT_POOL, INPUT_MODEL_TIER, and INPUT_MAX_TOOL_CALLS in runActionFromEnv', async () => {
    const baseEnv = {
      GITHUB_REPOSITORY: 'harlan-zw/pulld',
      GITHUB_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
      INPUT_RELAY_URL: 'https://relay.pulld.dev',
      INPUT_PROMPT: 'Check monitor status.',
    }

    const badPool = await runActionFromEnv({ ...baseEnv, INPUT_POOL: 'invalid pool!' })
    expect(badPool._tag).toBe('Err')
    if (badPool._tag === 'Err')
      expect(badPool.error.message).toContain('Invalid pool name')

    const badTier = await runActionFromEnv({ ...baseEnv, INPUT_MODEL_TIER: 'ultra' })
    expect(badTier._tag).toBe('Err')
    if (badTier._tag === 'Err')
      expect(badTier.error.message).toContain('Unsupported model-tier')

    const badMaxCalls = await runActionFromEnv({ ...baseEnv, INPUT_MAX_TOOL_CALLS: '101' })
    expect(badMaxCalls._tag).toBe('Err')
    if (badMaxCalls._tag === 'Err')
      expect(badMaxCalls.error.message).toContain('max-tool-calls')
  })
})
