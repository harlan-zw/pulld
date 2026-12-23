import type { JobSpec } from '../src/protocol.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runAction } from '../src/action.ts'
import { buildDriverSystemPrompt } from '../src/drivers/proposals.ts'

const HEAD = 'a'.repeat(40)
const BASE = 'b'.repeat(40)

interface Scenario {
  policy: string
  title?: string
  label?: string
  isSecurityPass?: boolean
}

/** Starts a review and returns the job that the Action sends to the relay. */
async function queueReview({ policy, title = 'fix: total', label, isSecurityPass = false }: Scenario): Promise<JobSpec> {
  const pull = {
    number: 7,
    title,
    state: 'open',
    user: { login: 'dev', type: 'User' },
    labels: label ? [{ name: label }] : [],
    head: { sha: HEAD, ref: 'change', repo: { full_name: 'acme/app' } },
    base: { sha: BASE, ref: 'main', repo: { full_name: 'acme/app' } },
  }
  const jobs: JobSpec[] = []
  const workspaceDir = await mkdtemp(join(tmpdir(), 'pulld-classification-'))
  await runAction({
    relayUrl: 'https://relay.example.com',
    repository: 'acme/app',
    headSha: HEAD,
    baseRef: 'main',
    workspaceDir,
    eventName: 'pull_request',
    eventPayload: { action: 'synchronize', number: 7, pull_request: pull, repository: { full_name: 'acme/app' } },
    relayToken: 'static-client-token',
    githubToken: 'gh-token',
    skipSnapshot: true,
    metadata: { prDiff: '+total' },
    ...(isSecurityPass ? { isSecurityPass, trigger: 'pr_review', prompt: 'Look for security defects.' } : {}),
    onLog: () => {},
    fetch: async (input, init) => {
      const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
      if (path === '/v1/jobs') {
        jobs.push(JSON.parse(String(init?.body)))
        return Response.json({}, { status: 400 })
      }
      if (path === '/contents/.pulld.yaml')
        return Response.json({ type: 'file', encoding: 'base64', size: policy.length, content: btoa(policy) })
      if (path === '/pulls/7')
        return Response.json(pull)
      if (path === '/pulls/7/files')
        return Response.json([{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' }])
      return Response.json(/\/(?:comments|reviews)$/.test(path) ? [] : {}, { status: path.startsWith('/contents/') ? 404 : 200 })
    },
  }).finally(() => rm(workspaceDir, { recursive: true, force: true }))
  expect(jobs).toHaveLength(1)
  return jobs[0]!
}

const asksForClassification = (job: JobSpec): boolean => job.prompt.includes('`classification`')
const showsFormat = (job: JobSpec): boolean => buildDriverSystemPrompt(job).includes('"classification":{')

const NO_MODE = 'preset: balanced\n'
const urgent = [
  { title: 'Revert "feat: add math"' },
  { label: 'incident' },
  { label: 'break-glass' },
]

it.each(urgent)('does not ask for a classification that the repository does not use: %o', async (change) => {
  const job = await queueReview({ policy: NO_MODE, ...change })
  expect(asksForClassification(job)).toBe(false)
  expect(showsFormat(job)).toBe(false)
  expect(job.prompt).toContain('Break glass is active')
})

it.each([NO_MODE, 'classifierMode: enforce\n'])('does not ask the security pass for a classification: %j', async (policy) => {
  const job = await queueReview({ policy, label: 'incident', isSecurityPass: true })
  expect(asksForClassification(job)).toBe(false)
  expect(showsFormat(job)).toBe(false)
})

it.each([
  'classifierMode: observe\n',
  'classifierMode: enforce\n',
  'systemProfile:\n  productType: service\n',
])('asks for a classification and shows the format: %j', async (policy) => {
  for (const change of [{}, ...urgent]) {
    const job = await queueReview({ policy, ...change })
    expect(asksForClassification(job)).toBe(true)
    expect(showsFormat(job)).toBe(true)
  }
})

it('leaves the prompt of a normal pull request alone', async () => {
  const job = await queueReview({ policy: NO_MODE })
  expect(asksForClassification(job)).toBe(false)
  expect(job.prompt).not.toContain('Break glass')
})
