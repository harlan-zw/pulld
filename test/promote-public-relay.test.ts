import { describe, expect, it } from 'vitest'
import { promotePublicRelay } from '../scripts/promote-public-relay.ts'

const base = '00000000-aaaa-4444-8000-000000000001'
const staged = '00000000-bbbb-4444-8000-000000000002'
const env = {
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch',
  PUBLIC_BASE_VERSION: base,
  PUBLIC_SECRET_VERSION: staged,
  CLOUDFLARE_ACCOUNT_ID: 'a'.repeat(32),
  CLOUDFLARE_API_TOKEN: 'fixture',
}

function version(id: string, number: number) {
  return {
    id,
    number,
    resources: {
      script: { etag: 'same-code' },
      script_runtime: { compatibility_date: '2026-01-01' },
      bindings: [{ type: 'secret_text', name: 'AUTH' }, { type: 'r2_bucket', name: 'SNAPSHOTS' }],
    },
  }
}

function cloudflare() {
  const previous = version(base, 17)
  const next = version(staged, 18)
  next.resources.bindings.unshift({ type: 'secret_text', name: 'NEW' })
  next.resources.bindings.reverse()
  const active = { versions: [{ version_id: base, percentage: 100 }] }
  const state = { latest: staged, next, active }
  const writes: unknown[] = []
  const request: typeof fetch = async (input, init) => {
    const root = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/pulld-public-relay`
    const url = String(input)
    const ok = (result: unknown) => Response.json({ success: true, result })
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body))
      writes.push({ url, body })
      active.versions = body.versions
      return ok({ id: 'deployment' })
    }
    if (url === `${root}/versions`)
      return ok({ items: [{ id: state.latest }] })
    if (url === `${root}/deployments`)
      return ok({ deployments: [active] })
    if (url === `${root}/versions/${base}`)
      return ok(previous)
    if (url === `${root}/versions/${staged}`)
      return ok(next)
    throw new Error('Unexpected request.')
  }
  return { state, request, writes }
}

describe('public relay secret promotion', () => {
  it('routes all traffic to the staged public version after a secret addition', async () => {
    const { request, writes } = cloudflare()
    await promotePublicRelay(env, request)
    expect(writes).toEqual([{
      url: `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/workers/scripts/pulld-public-relay/deployments`,
      body: { strategy: 'percentage', versions: [{ version_id: staged, percentage: 100 }] },
    }])
  })

  it.each([
    { GITHUB_REF: 'refs/heads/topic' },
    { GITHUB_EVENT_NAME: 'push' },
    { PUBLIC_BASE_VERSION: '' },
    { PUBLIC_SECRET_VERSION: '' },
    { PUBLIC_SECRET_VERSION: base },
    { PUBLIC_SECRET_VERSION: `${staged}; echo unexpected` },
  ])('rejects invalid dispatch %j before contacting Cloudflare', async (patch) => {
    let requests = 0
    await expect(promotePublicRelay({ ...env, ...patch }, async () => {
      requests++
      return Response.error()
    })).rejects.toThrow()
    expect(requests).toBe(0)
  })

  const invalid: Record<string, (state: ReturnType<typeof cloudflare>['state']) => void> = {
    'stale base': s => s.active.versions = [{ version_id: staged, percentage: 100 }],
    'split traffic': s => s.active.versions = [{ version_id: base, percentage: 90 }, { version_id: staged, percentage: 10 }],
    'newer upload': s => s.latest = base,
    'intervening version': s => s.next.number++,
    'changed code': s => s.next.resources.script.etag = 'different',
    'missing digest': s => s.next.resources.script.etag = '',
    'changed compatibility': s => s.next.resources.script_runtime.compatibility_date = '2026-02-01',
    'removed binding': s => s.next.resources.bindings.shift(),
    'removed secret': s => s.next.resources.bindings.splice(1, 1),
  }
  it.each(Object.entries(invalid))('never deploys with %s', async (_, change) => {
    const { request, state, writes } = cloudflare()
    change(state)
    await expect(promotePublicRelay(env, request)).rejects.toThrow()
    expect(writes).toHaveLength(0)
  })

  it('keeps Cloudflare response bodies out of workflow errors', async () => {
    await expect(promotePublicRelay(env, async () => new Response('private response')))
      .rejects
      .toThrow('Cloudflare request failed')
  })

  it('fails without retrying when the serving version is unconfirmed', async () => {
    const { request } = cloudflare()
    let attempts = 0
    await expect(promotePublicRelay(env, (input, init) => {
      if (init?.method !== 'POST')
        return request(input, init)
      attempts++
      return Promise.resolve(Response.json({ success: true, result: { id: 'deployment' } }))
    })).rejects.toThrow('Check the active deployment')
    expect(attempts).toBe(1)
  })
})
