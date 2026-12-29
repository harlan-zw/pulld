import type { JobSpec } from '../src/protocol.ts'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { TRUSTED_RULE_FILES } from '../src/advisory/index.ts'
import { readBaseRules } from '../src/base-rules.ts'
import { DEFAULT_DAEMON_PROFILE } from '../src/profile.ts'
import { prepareJobSandbox } from '../src/sandbox.ts'

const folders: string[] = []
afterEach(() => Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true }))))

async function openArchive(files: Record<string, string>, job: Partial<JobSpec>): Promise<{ spec: JobSpec, workspaceDir: string }> {
  const folder = await mkdtemp(join(tmpdir(), 'pulld-base-rules-'))
  folders.push(folder)
  for (const [name, content] of Object.entries(files))
    await writeFile(join(folder, name), content)
  const spec: JobSpec = {
    id: 'job',
    repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), prNumber: 1 },
    trigger: 'pr_review',
    trustTier: 'untrusted',
    backend: 'auto',
    prompt: 'Review.',
    allowedOutputs: ['post_review'],
    limits: { timeoutSec: 5 },
    metadata: { instructionsFromBase: true },
    ...job,
  }
  const sandbox = await prepareJobSandbox({ job: spec, profile: DEFAULT_DAEMON_PROFILE, snapshotArchive: execFileSync('tar', ['-czf', '-', '-C', folder, '.']) })
  if (sandbox._tag === 'Err')
    throw new Error(sandbox.error.message)
  folders.push(sandbox.value.rootDir)
  return { spec, workspaceDir: sandbox.value.workspaceDir }
}

async function readRules(files: Record<string, string>, job: Partial<JobSpec> = {}): Promise<string> {
  const { spec, workspaceDir } = await openArchive(files, job)
  return (await readBaseRules(spec, workspaceDir)).text
}

async function openWorkspace(files: Record<string, string>, job: Partial<JobSpec> = {}): Promise<string[]> {
  return readdir((await openArchive(files, job)).workspaceDir)
}

describe('readBaseRules', () => {
  it('gives a review the rules of the base, the review rules first and each text once', async () => {
    const rules = await readRules({ 'AGENTS.md': 'Use tabs.\n', 'CLAUDE.md': 'Use tabs.\n', 'REVIEW.md': 'Check the sums.\n', 'README.md': 'Hello.' })
    expect(rules).toContain('--- REVIEW.md ---\nCheck the sums.\n--- AGENTS.md ---\nUse tabs.')
    expect(rules).toContain('come from the base branch')
    expect(rules).not.toContain('CLAUDE.md')
    expect(rules).not.toContain('Hello.')
  })

  it('names each file whose text is in the prompt, and no other file', async () => {
    const { spec, workspaceDir } = await openArchive({ 'AGENTS.md': 'Use tabs.\n', 'CLAUDE.md': 'Use tabs.\n', 'REVIEW.md': '@AGENTS.md\n', 'VISION.md': 'x'.repeat(9_000), 'README.md': 'Hello.' }, {})
    expect((await readBaseRules(spec, workspaceDir)).files).toEqual(['AGENTS.md', 'CLAUDE.md', 'VISION.md (first part)'])
  })

  it('gives a review the rules that the relay read from the base', async () => {
    const metadata = { webhookOrigin: true, trustedOverlay: { 'AGENTS.md': 'Base rule.' } }
    const rules = await readRules({ 'AGENTS.md': 'Rule of the change.', 'REVIEW.md': 'Rule of the change.' }, { metadata })
    expect(rules).toContain('Base rule.')
    expect(rules).not.toContain('Rule of the change.')
  })

  it('leaves out a file whose name is a rule file only for some file systems', async () => {
    // A Mac opens the first one as VISION.md.
    const files = { 'VI\u017FION.md': 'Rule of the change.', 'review.MD': 'Rule of the change.', 'README.md': 'Hello.' }
    expect(await openWorkspace(files, { metadata: {} })).toEqual(['README.md'])
  })

  it.each([
    ['the job does not say where the files come from', { metadata: {} }],
    ['the job says that they do not come from the base', { metadata: { instructionsFromBase: false } }],
    ['the job is a trusted repair', { trigger: 'repair', trustTier: 'trusted', allowedOutputs: ['propose_patch'] }],
  ] satisfies [string, Partial<JobSpec>][])('gives no rules when %s', async (_label, job) => {
    expect(await readRules({ 'AGENTS.md': 'Use tabs.', 'REVIEW.md': 'Check the sums.' }, job)).toBe('')
  })

  it.each([
    ['an answer on a pull request', { trigger: 'issue_comment', trustTier: 'trusted', allowedOutputs: ['comment'] }],
    ['the triage of an issue', { trigger: 'issue_opened', allowedOutputs: ['triage_issue'], repo: { owner: 'acme', name: 'app', headSha: 'a'.repeat(40), issueNumber: 2 }, metadata: { webhookOrigin: true, trustedOverlay: { 'AGENTS.md': 'Use tabs.' } } }],
  ] satisfies [string, Partial<JobSpec>][])('gives the rules to %s too', async (_label, job) => {
    expect(await readRules({ 'AGENTS.md': 'Use tabs.' }, job)).toContain('--- AGENTS.md ---\nUse tabs.')
  })

  it.each([
    ['a link to a file in the project', 'docs-rules.md', { 'docs-rules.md': 'Rule of the change.' }],
    ['a link to a file that is gone', '../shared/rules.md', {}],
    ['a file that only names another one', '@CLAUDE.md\n', {}],
  ])('leaves out %s', async (_label, content, files) => {
    // Git stores a link as the path of its target.
    const rules = await readRules({ 'AGENTS.md': content, 'REVIEW.md': 'Check the sums.', ...files })
    expect(rules).toContain('Check the sums.')
    expect(rules).not.toContain('AGENTS.md')
    expect(rules).not.toContain(content.trim())
  })

  it.each(['Use tabs.', 'Use tabs only', 'https://example.org/rules', 'TODO'])('keeps the short rule %j', async (rule) => {
    const others = rule.includes('/') ? {} : { [rule]: 'A file of the change.' }
    expect(await readRules({ 'AGENTS.md': rule, ...others })).toContain(`--- AGENTS.md ---\n${rule}`)
  })

  it('reads every rule file that the review comment names', async () => {
    const names = TRUSTED_RULE_FILES.filter(name => name !== '.pulld.yaml')
    const rules = await readRules(Object.fromEntries(names.map(name => [name, `Rule in ${name}.`])))
    for (const name of names)
      expect(rules).toContain(`Rule in ${name}.`)
  })

  it('shortens long rules', async () => {
    const rules = await readRules(Object.fromEntries(['REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md'].map(name => [name, name.padEnd(9_000, '.')])))
    expect(rules.length).toBeLessThan(16_500)
  })

  it('reads the files that a review keeps, not the file system behind them', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'pulld-base-rules-'))
    folders.push(folder)
    const outside = join(await mkdtemp(join(tmpdir(), 'pulld-base-rules-')), 'outside.md')
    folders.push(dirname(outside))
    await writeFile(outside, 'A file of this machine.')
    await symlink(outside, join(folder, 'AGENTS.md'))
    const job = { repo: { prNumber: 1 }, trustTier: 'untrusted', allowedOutputs: ['post_review'], metadata: { instructionsFromBase: true } } as unknown as JobSpec
    expect(await readBaseRules(job, folder)).toEqual({ text: '', files: [] })
  })
})
