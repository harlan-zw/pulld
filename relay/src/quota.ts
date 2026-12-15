import type { Env } from './index.ts'
import { isPlainObject } from '../../src/types.ts'

export async function requestQuota(
  env: Env,
  name: string,
  quota: { bucket: string, limit: number, windowMs: number } | { githubOwnerId: string },
): Promise<{ allowed: boolean, retryAfterSec?: number }> {
  try {
    const quotaStub = env.BRIDGE_RELAY.getByName(name)
    const res = await quotaStub.fetch(new Request('https://internal.pulld/internal/quota', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(quota),
    }))
    if (!res.ok)
      return { allowed: false, retryAfterSec: 60 }
    const data: unknown = await res.json()
    if (isPlainObject(data) && typeof data.allowed === 'boolean') {
      const retryAfterSec = typeof data.retryAfterSec === 'number' && Number.isFinite(data.retryAfterSec)
        ? data.retryAfterSec
        : undefined
      return {
        allowed: data.allowed,
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
      }
    }
    return { allowed: false, retryAfterSec: 60 }
  }
  catch {
    return { allowed: false, retryAfterSec: 60 }
  }
}
