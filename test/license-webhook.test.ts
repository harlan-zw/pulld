import { Buffer } from 'node:buffer'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { generatePulldLicenseKeyPair, verifyPulldLicense } from '../src/license.ts'

vi.mock('cloudflare:workers', () => {
  return {
    DurableObject: class DurableObject {
      ctx: unknown
      env: unknown
      constructor(ctx: unknown, env: unknown) {
        this.ctx = ctx
        this.env = env
      }
    },
  }
})

function signPolarHeaders(options: {
  body: string
  secret: string
  webhookId: string
  timestampSec: number
}): HeadersInit {
  const keyBytes = options.secret.startsWith('whsec_')
    ? Buffer.from(options.secret.slice('whsec_'.length), 'base64')
    : Buffer.from(options.secret, 'utf8')
  const signedContent = `${options.webhookId}.${options.timestampSec}.${options.body}`
  const sig = createHmac('sha256', keyBytes).update(signedContent, 'utf8').digest('base64')
  return {
    'content-type': 'application/json',
    'webhook-id': options.webhookId,
    'webhook-timestamp': String(options.timestampSec),
    'webhook-signature': `v1,${sig}`,
  }
}

function signStripeHeaders(options: {
  body: string
  secret: string
  timestampSec: number
}): HeadersInit {
  const signedContent = `${options.timestampSec}.${options.body}`
  const sig = createHmac('sha256', Buffer.from(options.secret, 'utf8')).update(signedContent, 'utf8').digest('hex')
  return {
    'content-type': 'application/json',
    'stripe-signature': `t=${options.timestampSec},v1=${sig}`,
  }
}

function createFakeSql(db: DatabaseSync) {
  return {
    exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query)
      const trimmed = query.trim().toUpperCase()
      if (trimmed.startsWith('SELECT') || trimmed.startsWith('PRAGMA') || trimmed.includes('RETURNING')) {
        const rows = stmt.all(...(bindings as never[])) as T[]
        return {
          toArray: () => rows,
          one: () => rows[0],
        }
      }
      stmt.run(...(bindings as never[]))
      return {
        toArray: () => [] as T[],
        one: () => undefined,
      }
    },
  }
}

describe('license-minting webhook (POST /webhooks/license)', () => {
  it('returns 404 when PULLD_LICENSE_SIGNING_KEY or PULLD_LICENSE_WEBHOOK_SECRET is missing', async () => {
    const { handleLicenseWebhook } = await import('../relay/src/license-webhook.ts')
    const keys = generatePulldLicenseKeyPair()

    const noSigningKey = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', { method: 'POST', body: '{}' }),
      env: { PULLD_LICENSE_WEBHOOK_SECRET: 'whsec_test' },
    })
    expect(noSigningKey.status).toBe(404)

    const noWebhookSecret = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', { method: 'POST', body: '{}' }),
      env: { PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem },
    })
    expect(noWebhookSecret.status).toBe(404)
  })

  it('verifies Polar order.paid (whsec_ and plain secret), mints Ed25519 token, POSTs to delivery URL, and never leaks licenseKey', async () => {
    const { handleLicenseWebhook } = await import('../relay/src/license-webhook.ts')
    const keys = generatePulldLicenseKeyPair()
    const nowSec = 1_750_000_000
    const polarSecret = `whsec_${Buffer.from('polar-secret-bytes-32-chars-long!').toString('base64')}`
    const delivered: Array<{ url: string, auth: string | null, idempotencyKey: string | null, body: Record<string, unknown> }> = []

    const payload = JSON.stringify({
      type: 'order.paid',
      data: {
        id: 'ord_polar_123',
        customer: { email: 'buyer@acme.dev' },
        product: { name: 'Pulld Team License' },
        metadata: { tier: 'team' },
      },
    })

    const res = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signPolarHeaders({ body: payload, secret: polarSecret, webhookId: 'msg_1', timestampSec: nowSec }),
        body: payload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: polarSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
        PULLD_LICENSE_DELIVERY_TOKEN: 'deliv_bearer_secret',
      },
      nowSec: () => nowSec,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers)
        delivered.push({
          url: String(input),
          auth: headers.get('authorization'),
          idempotencyKey: headers.get('idempotency-key'),
          body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
        })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })

    expect(res.status).toBe(200)
    const responseText = await res.text()
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.url).toBe('https://delivery.example/pulld-licenses')
    expect(delivered[0]?.auth).toBe('Bearer deliv_bearer_secret')
    expect(delivered[0]?.idempotencyKey).toBe('pulld-license:polar:ord_polar_123')
    expect(delivered[0]?.body).toMatchObject({
      email: 'buyer@acme.dev',
      orderId: 'ord_polar_123',
      tier: 'team',
    })
    const mintedKey = String(delivered[0]?.body.licenseKey ?? '')
    expect(mintedKey.startsWith('pulld_lic_v1.')).toBe(true)
    // NEVER return raw licenseKey to webhook caller.
    expect(responseText).not.toContain(mintedKey)
    expect(responseText).not.toContain('pulld_lic_v1.')

    // Verify minted token offline with the public key: no exp, hideBranding: true, matching tier & sub.
    const verified = verifyPulldLicense(mintedKey, keys.publicKeyPem, nowSec + 10_000_000)
    expect(verified).toEqual({
      _tag: 'Ok',
      value: {
        tier: 'team',
        sub: expect.stringMatching(/^order:[0-9a-f]{64}$/),
        hideBranding: true,
      },
    })

    // Non-order.paid Polar event is acknowledged and ignored without calling delivery.
    const ignoredPayload = JSON.stringify({ type: 'order.created', data: { id: 'ord_polar_124' } })
    const ignoredRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signPolarHeaders({ body: ignoredPayload, secret: polarSecret, webhookId: 'msg_2', timestampSec: nowSec }),
        body: ignoredPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: polarSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
      fetch: async () => {
        throw new Error('delivery must not be called for ignored events')
      },
    })
    expect(ignoredRes.status).toBe(200)
    expect(delivered).toHaveLength(1)
  })

  it('verifies Stripe checkout.session.completed (paid only), enforces 5-minute replay window, and fails closed on missing/failing delivery', async () => {
    const { handleLicenseWebhook } = await import('../relay/src/license-webhook.ts')
    const keys = generatePulldLicenseKeyPair()
    const nowSec = 1_750_000_000
    const stripeSecret = 'whsec_stripe_test_secret_1234567890'
    const paidPayload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_abc',
          payment_status: 'paid',
          customer_details: { email: 'founder@startup.io' },
          metadata: { tier: 'pro' },
        },
      },
    })

    // 1. Rejects replay outside 5-minute window (> 300s).
    const staleRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body: paidPayload, secret: stripeSecret, timestampSec: nowSec - 301 }),
        body: paidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
    })
    expect(staleRes.status).toBe(401)

    // 2. Rejects tampered signature.
    const badSigRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': `t=${nowSec},v1=${'0'.repeat(64)}`,
        },
        body: paidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
    })
    expect(badSigRes.status).toBe(401)

    // 3. Fails closed with 503 when PULLD_LICENSE_DELIVERY_URL is not configured.
    const noDeliveryRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body: paidPayload, secret: stripeSecret, timestampSec: nowSec }),
        body: paidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
      },
      nowSec: () => nowSec,
    })
    expect(noDeliveryRes.status).toBe(503)
    const noDeliveryText = await noDeliveryRes.text()
    expect(noDeliveryText).toContain('License delivery endpoint is not configured')
    expect(noDeliveryText).not.toContain('pulld_lic_v1.')

    // 4. Returns 502 if delivery endpoint fails (so Stripe retries) and never echoes licenseKey.
    const failedDeliveryRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body: paidPayload, secret: stripeSecret, timestampSec: nowSec }),
        body: paidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
      fetch: async (_url, init) => new Response(`echoed:${String(init?.body ?? '')}`, { status: 500 }),
    })
    expect(failedDeliveryRes.status).toBe(502)
    const failedText = await failedDeliveryRes.text()
    expect(failedText).not.toContain('pulld_lic_v1.')

    // 5. Ignores unpaid Stripe checkout sessions without failing or delivering.
    const unpaidPayload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_live_unpaid',
          payment_status: 'unpaid',
          customer_details: { email: 'unpaid@startup.io' },
        },
      },
    })
    const unpaidRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body: unpaidPayload, secret: stripeSecret, timestampSec: nowSec }),
        body: unpaidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
      },
      nowSec: () => nowSec,
    })
    expect(unpaidRes.status).toBe(200)

    // 6. Successful Stripe paid session mints valid pro token and delivers it.
    let deliveredBody: Record<string, unknown> | undefined
    const okRes = await handleLicenseWebhook({
      request: new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body: paidPayload, secret: stripeSecret, timestampSec: nowSec }),
        body: paidPayload,
      }),
      env: {
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
      fetch: async (_url, init) => {
        deliveredBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
    })
    expect(okRes.status).toBe(200)
    expect(deliveredBody).toMatchObject({
      email: 'founder@startup.io',
      orderId: 'cs_live_abc',
      tier: 'pro',
    })
    const verified = verifyPulldLicense(String(deliveredBody?.licenseKey ?? ''), keys.publicKeyPem, nowSec)
    expect(verified).toEqual({
      _tag: 'Ok',
      value: {
        tier: 'pro',
        sub: expect.stringMatching(/^order:[0-9a-f]{64}$/),
        hideBranding: true,
      },
    })
  })

  it('deduplicates delivered orders inside BridgeRelay DO and retries after transient 502 delivery failure', async () => {
    const relayModulePath: string = '../relay/src/index.ts'
    const { BridgeRelay } = await import(relayModulePath) as {
      BridgeRelay: new (ctx: unknown, env: unknown) => { fetch: (req: Request) => Promise<Response> }
    }
    const keys = generatePulldLicenseKeyPair()
    const stripeSecret = 'whsec_do_dedup_secret'
    const nowSec = Math.floor(Date.now() / 1000)

    const db = new DatabaseSync(':memory:')
    const ctx = {
      storage: {
        sql: createFakeSql(db),
        getAlarm: async () => null,
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      },
      getWebSockets: () => [],
      acceptWebSocket: () => {},
      waitUntil: () => {},
    }

    let deliveryAttempts = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => {
      deliveryAttempts += 1
      if (deliveryAttempts === 1)
        return new Response('temporary outage', { status: 503 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    try {
      const relay = new BridgeRelay(ctx as never, {
        BRIDGE_RELAY: {} as never,
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      })

      const body = JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_dedup_001',
            payment_status: 'paid',
            customer_details: { email: 'repeat@acme.dev' },
            metadata: { tier: 'pro' },
          },
        },
      })
      const makeReq = () => new Request('https://relay.example/webhooks/license', {
        method: 'POST',
        headers: signStripeHeaders({ body, secret: stripeSecret, timestampSec: nowSec }),
        body,
      })

      // Attempt 1 fails delivery -> 502 and NOT recorded as delivered.
      const first = await relay.fetch(makeReq())
      expect(first.status).toBe(502)
      expect(deliveryAttempts).toBe(1)

      // Attempt 2 succeeds delivery -> 200 and recorded in DO SQLite.
      const second = await relay.fetch(makeReq())
      expect(second.status).toBe(200)
      expect(deliveryAttempts).toBe(2)

      // Attempt 3 (webhook retry for same order) -> 200 duplicate, delivery NOT called again.
      const third = await relay.fetch(makeReq())
      expect(third.status).toBe(200)
      expect(await third.json()).toMatchObject({ ok: true, duplicate: true, orderId: 'cs_dedup_001' })
      expect(deliveryAttempts).toBe(2)
    }
    finally {
      globalThis.fetch = originalFetch
      db.close()
    }
  })
})
