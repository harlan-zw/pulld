import type { PublishedOutput } from '../src/publisher.ts'
import type { Scenario } from './fixtures/pull-request.ts'
import { describe, expect, it } from 'vitest'
import { publishWebhookJobOutputs } from '../relay/src/webhook.ts'
import { ok } from '../src/types.ts'
import { reviewed, reviewPullRequest } from './fixtures/pull-request.ts'

const policy = 'reviewers: [correctness, security]\n'
const owner = { login: 'lead', type: 'User', association: 'OWNER' }
/** An ordinary file. Only the author can be a reason for a second pass. */
const passes = async (scenario: Partial<Scenario> = {}) => (await reviewPullRequest({ jobs: [reviewed([])], policy, author: owner, path: 'src/math.ts', ...scenario })).started

describe('the separate security pass in GitHub Actions', () => {
  // The workflow of this project asks for `untrusted`, also for the changes of its owner.
  it.each([undefined, 'untrusted'] as const)('does not run for our own ordinary change (tier: %s)', async (trustTier) => {
    expect(await passes({ trustTier })).toBe(1)
    expect(await passes({ trustTier, author: { login: 'mate', type: 'User', association: 'CONTRIBUTOR', permission: 'write' } })).toBe(1)
    expect(await passes({ trustTier, author: { login: 'acme-agent[bot]', type: 'Bot', appOwner: { login: 'acme', type: 'Organization' } } })).toBe(1)
  })

  it.each([undefined, 'untrusted'] as const)('runs for a change that touches a risky file (tier: %s)', async (trustTier) => {
    expect(await passes({ trustTier, path: 'src/auth.ts' })).toBe(2)
  })

  it.each<[string, Partial<Scenario>]>([
    ['a fork', { fork: 'stranger/app' }],
    ['a fork of the owner', { fork: 'lead/app' }],
    ['a fork that is gone', { fork: null }],
    ['a stranger with a branch here', { author: { login: 'stranger', type: 'User', association: 'NONE' } }],
    ['a person who can only read', { author: { login: 'reader', type: 'User', association: 'CONTRIBUTOR', permission: 'read' } }],
    ['the App of somebody else', { author: { login: 'renovate[bot]', type: 'Bot', appOwner: { login: 'mend', type: 'Organization' } } }],
    ['an App that GitHub does not show', { author: { login: 'hidden[bot]', type: 'Bot' } }],
  ])('runs for %s, however the review starts', async (_name, scenario) => {
    for (const askedBy of [undefined, 'command', 'label', 'button'] as const) {
      for (const trustTier of [undefined, 'untrusted'] as const)
        expect(await passes({ ...scenario, askedBy, trustTier }), `${askedBy ?? 'push'}, ${trustTier ?? 'trusted'}`).toBe(2)
    }
  })
})

/** The App does not run the pass. It says that one is missing, and its check does not pass. */
async function checkOfApp(path: string, isFork = false) {
  let conclusion: unknown
  const published = await publishWebhookJobOutputs({
    checksEarlier: true,
    record: {
      jobId: 'j1',
      repo: 'acme/app',
      prNumber: 7,
      checkRunId: 5,
      headSha: 'a'.repeat(40),
      baseSha: 'b'.repeat(40),
      baseRef: 'main',
      isFork,
      allowedOutputs: ['post_review'],
      changedFiles: ['src/math.ts', path].map(name => ({ path: name, status: 'modified', additions: 1, deletions: 1, previousFilename: null })),
      trustedPolicyYaml: policy,
    },
    proposals: [{ type: 'post_review', prNumber: 7, event: 'COMMENT', body: '', comments: [], findings: [] }],
    status: 'succeeded',
    autoMergePaused: false,
    appAuth: {
      appId: 42,
      token: async () => ok({ token: 'ghs_test_token', expiresAt: '2099-01-01T00:00:00Z', installationId: 1 }),
      identity: async () => ok({ id: 42, slug: 'pulld-bot' }),
      invalidate: () => {},
    },
    fetch: async (input, init) => {
      const route = new URL(String(input instanceof Request ? input.url : input)).pathname.replace('/repos/acme/app', '')
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (route.startsWith('/check-runs'))
        conclusion = body.output?.summary ?? body.output?.title
      if (route === '/pulls/7')
        return Response.json({ number: 7, state: 'open', head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40) }, labels: [] })
      return Response.json(/\/(?:comments|reviews)$/.test(route) && init?.method !== 'POST' ? [] : { id: 91 })
    },
  })
  const text = published._tag === 'Ok' ? published.value.map((output: PublishedOutput) => JSON.stringify(output)).join() : published.error.message
  return `${String(conclusion)} ${text}`
}

describe('the separate security pass in the App', () => {
  it.each([
    ['src/other.ts', false, false],
    ['COPY.md', false, false],
    ['AGENTS.md', false, true],
    ['src/other.ts', true, true],
  ])('is missing for %s from a fork (%s): %s', async (path, isFork, missing) => {
    expect((await checkOfApp(path, isFork)).includes('security')).toBe(missing)
  })
})
