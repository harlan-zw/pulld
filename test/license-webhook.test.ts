import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { handleLicenseWebhook } from '../relay/src/license-webhook.ts'
import { generatePulldLicenseKeyPair, signPulldLicense, verifyPulldLicense } from '../src/license.ts'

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

const checkout = {
  id: 'cs_live_abc',
  mode: 'payment',
  payment_status: 'paid',
  amount_total: 4900,
  customer_details: { email: 'founder@startup.io' },
  metadata: { tier: 'team', product_id: 'prod_pro' },
}
const stripeConfig = {
  PULLD_LICENSE_STRIPE_RESTRICTED_KEY: 'rk_test_mock',
  PULLD_LICENSE_PRO_PRODUCT_ID: 'prod_pro',
}
function stripeItems(...products: string[]) {
  return Response.json({
    has_more: false,
    data: products.map(product => ({ amount_total: 4900, price: { product } })),
  })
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
  const env = {
    PULLD_LICENSE_WEBHOOK_SECRET: 'test-secret',
    PULLD_LICENSE_SIGNING_KEY: generatePulldLicenseKeyPair().privateKeyPem,
    PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
  }

  function signedOrder(provider: 'polar' | 'stripe', order: Record<string, unknown>) {
    const body = JSON.stringify(provider === 'polar'
      ? { type: 'order.paid', data: order }
      : { type: 'checkout.session.completed', data: { object: order } })
    const signing = { body, secret: env.PULLD_LICENSE_WEBHOOK_SECRET, timestampSec: Math.floor(Date.now() / 1000) }
    const headers = provider === 'polar' ? signPolarHeaders({ ...signing, webhookId: 'msg_1' }) : signStripeHeaders(signing)
    return new Request('https://relay.example/webhooks/license', { method: 'POST', headers, body })
  }

  const polarOrder = { id: 'ord_123', product_id: 'polar_pro', paid: true, total_amount: 4900, subscription_id: null }

  it.each([
    { product_id: 'other', product: { name: 'Pulld Pro', id: 'polar_pro' }, metadata: { tier: 'team' } },
    { product_id: undefined },
    { subscription_id: 'sub_other' },
    { total_amount: 0 },
    { paid: false },
  ])('ignores ineligible Polar orders %j', async (order) => {
    const delivery = vi.fn(async () => new Response())
    const res = await handleLicenseWebhook({
      request: signedOrder('polar', { ...polarOrder, ...order }),
      env: { ...env, PULLD_LICENSE_PRO_PRODUCT_ID: 'polar_pro' },
      fetch: delivery,
    })
    expect(await res.json()).toMatchObject({ ignored: true })
    expect(delivery).not.toHaveBeenCalled()
  })

  it.each([
    {},
    { PULLD_LICENSE_PRO_PRODUCT_ID: 'polar_pro', PULLD_LICENSE_TEAM_PRODUCT_ID: 'polar_pro' },
    { PULLD_LICENSE_PRO_PRODUCT_ID: 'polar_pro', PULLD_LICENSE_TEAM_PRODUCT_ID: ' ' },
    { PULLD_LICENSE_PRO_PRODUCT_ID: 'x'.repeat(257), PULLD_LICENSE_TEAM_PRODUCT_ID: 'polar_team' },
    { PULLD_LICENSE_PRO_PRODUCT_ID: 'polar_pro', PULLD_LICENSE_TEAM_PRODUCT_ID: 'bad\nvalue' },
  ])('returns a retryable error for missing or ambiguous product configuration %j', async (config) => {
    const delivery = vi.fn(async () => new Response())
    const res = await handleLicenseWebhook({ request: signedOrder('polar', polarOrder), env: { ...env, ...config }, fetch: delivery })
    expect(res.status).toBe(503)
    expect(delivery).not.toHaveBeenCalled()
  })

  it.each([
    { products: ['prod_other'], mode: 'payment' },
    { products: ['prod_other', 'prod_pro'], mode: 'payment' },
    { products: ['prod_pro'], mode: 'subscription' },
  ])('ignores ineligible Stripe checkouts %j even with matching metadata', async ({ products, mode }) => {
    const delivery = vi.fn(async () => new Response())
    const res = await handleLicenseWebhook({
      request: signedOrder('stripe', { ...checkout, mode }),
      env: { ...env, ...stripeConfig },
      fetch: async url => String(url).startsWith('https://api.stripe.com/') ? stripeItems(...products) : delivery(),
    })
    expect(await res.json()).toMatchObject({ ignored: true })
    expect(delivery).not.toHaveBeenCalled()
  })

  it('requires a restricted key before looking up Stripe products', async () => {
    const lookup = vi.fn(async () => new Response('unavailable', { status: 503 }))
    const missing = await handleLicenseWebhook({
      request: signedOrder('stripe', checkout),
      env: { ...env, PULLD_LICENSE_PRO_PRODUCT_ID: 'prod_pro' },
      fetch: lookup,
    })
    expect(missing.status).toBe(503)
    expect(lookup).not.toHaveBeenCalled()
  })

  it.each([
    Response.redirect('https://unexpected.example/checkout', 307),
    new Response('unavailable', { status: 503 }),
    new Response('invalid JSON'),
    Response.json({ data: [{ amount_total: 4900, price: {} }], has_more: false }),
  ])('defers Stripe delivery if the product lookup fails (case %$)', async (response) => {
    const lookup = vi.fn(async () => response)
    const failed = await handleLicenseWebhook({ request: signedOrder('stripe', checkout), env: { ...env, ...stripeConfig }, fetch: lookup })
    expect(failed.status).toBe(502)
    expect(lookup).toHaveBeenCalledExactlyOnceWith('https://api.stripe.com/v1/checkout/sessions/cs_live_abc/line_items?limit=2', expect.objectContaining({
      headers: { 'authorization': 'Bearer rk_test_mock', 'stripe-version': '2026-08-26.dahlia' },
      redirect: 'manual',
    }))
  })

  it('stops at a delivery redirect without forwarding the license', async () => {
    const delivery = vi.fn(async () => Response.redirect('https://unexpected.example/delivery', 307))
    const result = await handleLicenseWebhook({
      request: signedOrder('polar', polarOrder),
      env: { ...env, PULLD_LICENSE_PRO_PRODUCT_ID: 'polar_pro' },
      fetch: delivery,
    })
    expect(result.status).toBe(502)
    expect(delivery).toHaveBeenCalledExactlyOnceWith(env.PULLD_LICENSE_DELIVERY_URL, expect.objectContaining({ redirect: 'manual' }))
  })

  it('returns 404 when PULLD_LICENSE_SIGNING_KEY or PULLD_LICENSE_WEBHOOK_SECRET is missing', async () => {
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
    const keys = generatePulldLicenseKeyPair()
    const nowSec = 1_750_000_000
    const polarSecret = `whsec_${Buffer.from('polar-secret-bytes-32-chars-long!').toString('base64')}`
    const delivered: Array<{ url: string, auth: string | null, idempotencyKey: string | null, body: Record<string, unknown> }> = []

    const payload = JSON.stringify({
      type: 'order.paid',
      data: {
        ...polarOrder,
        id: 'ord_polar_123',
        customer: { email: 'buyer@acme.dev' },
        metadata: { tier: 'pro' },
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
        PULLD_LICENSE_TEAM_PRODUCT_ID: polarOrder.product_id,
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

    // The steps in relay/README.md make the same key by hand. The provider and the tier are part of it.
    const byHand = (order: string, tier: 'pro' | 'team') => signPulldLicense({ tier, sub: `order:${createHash('sha256').update(order).digest('hex')}`, hideBranding: true }, keys.privateKeyPem)
    expect(byHand('polar:ord_polar_123', 'team')).toEqual({ _tag: 'Ok', value: mintedKey })
    expect(byHand('ord_polar_123', 'team')).not.toEqual({ _tag: 'Ok', value: mintedKey })
    expect(byHand('polar:ord_polar_123', 'pro')).not.toEqual({ _tag: 'Ok', value: mintedKey })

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
    const keys = generatePulldLicenseKeyPair()
    const nowSec = 1_750_000_000
    const stripeSecret = 'whsec_stripe_test_secret_1234567890'
    const paidPayload = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: checkout,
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
        ...stripeConfig,
      },
      nowSec: () => nowSec,
      fetch: async () => stripeItems('prod_pro'),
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
        ...stripeConfig,
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
      fetch: async (url, init) => String(url).startsWith('https://api.stripe.com/')
        ? stripeItems('prod_pro')
        : new Response(`echoed:${String(init?.body ?? '')}`, { status: 500 }),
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
        ...stripeConfig,
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      },
      nowSec: () => nowSec,
      fetch: async (url, init) => {
        if (String(url).startsWith('https://api.stripe.com/'))
          return stripeItems('prod_pro')
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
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
    let lookups = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (url: string) => {
      if (String(url).startsWith('https://api.stripe.com/')) {
        lookups += 1
        return stripeItems('prod_pro')
      }
      deliveryAttempts += 1
      if (deliveryAttempts === 1)
        return new Response('temporary outage', { status: 503 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    try {
      const relay = new BridgeRelay(ctx as never, {
        BRIDGE_RELAY: {} as never,
        ...stripeConfig,
        PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
        PULLD_LICENSE_WEBHOOK_SECRET: stripeSecret,
        PULLD_LICENSE_DELIVERY_URL: 'https://delivery.example/pulld-licenses',
      })

      const body = JSON.stringify({
        type: 'checkout.session.completed',
        data: {
          object: {
            ...checkout,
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
      expect(await third.json()).toMatchObject({ ok: true, duplicate: true, orderId: 'cs_dedup_001', tier: 'pro' })
      expect(lookups).toBe(2)
      expect(deliveryAttempts).toBe(2)
    }
    finally {
      globalThis.fetch = originalFetch
      db.close()
    }
  })

  const keys = generatePulldLicenseKeyPair()
  const linkEnv = {
    ...env,
    ...stripeConfig,
    PULLD_LICENSE_SIGNING_KEY: keys.privateKeyPem,
    PULLD_LICENSE_PUBLIC_KEY: keys.publicKeyPem,
    PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID: 'plink_abc',
    PULLD_LICENSE_STRIPE_PRICE_ID: 'price_abc',
  }
  const link = {
    id: 'plink_abc',
    url: 'https://buy.stripe.com/test_abc',
    active: true,
    livemode: false,
    allow_promotion_codes: false,
    optional_items: [],
    line_items: {
      has_more: false,
      data: [{ quantity: 1, adjustable_quantity: null, price: { id: 'price_abc', currency: 'usd', active: true, type: 'one_time', unit_amount: 4900, product: 'prod_pro' } }],
    },
  }

  async function checkoutRelay(config: Record<string, unknown>, db = new DatabaseSync(':memory:')) {
    const path: string = '../relay/src/index.ts'
    const { default: worker, BridgeRelay } = await import(path)
    const alarms: number[] = []
    const relay = new BridgeRelay({ getWebSockets: () => [], storage: { sql: createFakeSql(db), sync: async () => {}, getAlarm: async () => null, setAlarm: async (at: number) => void alarms.push(at) } }, config)
    const bindings = { ...config, BRIDGE_RELAY: { getByName: () => relay } }
    return {
      alarms,
      request: (input: Request) => worker.fetch(input, bindings) as Promise<Response>,
      checkout: () => worker.fetch(new Request('https://relay.example/license/checkout'), bindings) as Promise<Response>,
      alarm: () => relay.alarm() as Promise<void>,
      close: () => db.close(),
    }
  }

  const testBuyer = 'orders@example.org'
  const mailEnv = {
    ...linkEnv,
    PULLD_LICENSE_DELIVERY_URL: '',
    PULLD_LICENSE_DELIVERY_METHOD: 'cloudflare',
    PULLD_LICENSE_EMAIL_TEST_TO: testBuyer,
  }

  function paidEmailOrder(email = testBuyer) {
    return signedOrder('stripe', { ...checkout, id: 'cs_test_mail', livemode: false, customer_details: { email }, payment_link: link.id })
  }

  function stubStripe() {
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.startsWith('https://api.stripe.com/v1/payment_links/'))
        return Response.json(link)
      if (url.startsWith('https://api.stripe.com/v1/checkout/sessions/'))
        return Response.json({ has_more: false, data: [{ ...link.line_items.data[0], amount_total: 4900, amount_discount: 0 }] })
      throw new Error('Unexpected destination')
    })
  }

  it.each([
    'bill.o\'neill+pulld@example.org',
    'sales@shop.xn--p1ai',
  ])('emails one offline key to the Stripe buyer and remembers acceptance after restart (%s)', async (email) => {
    const db = new DatabaseSync(':memory:')
    const send = vi.fn(async (_mail: { subject: string, html: string, text: string }) => ({ messageId: 'message-id' }))
    const settings = { ...mailEnv, PULLD_LICENSE_EMAIL_TEST_TO: email, PULLD_LICENSE_EMAIL: { send } }
    const relay = await checkoutRelay(settings, db)
    stubStripe()
    try {
      expect(await (await relay.checkout()).json()).toMatchObject({ url: link.url })
      const response = await relay.request(paidEmailOrder(email))
      expect(await response.json()).toMatchObject({ delivered: true })
      // The relay wakes up to forget the order.
      expect(Math.round((relay.alarms[0]! - Date.now()) / 86_400_000)).toBe(90)
      const restarted = await checkoutRelay(settings, db)
      expect(await (await restarted.request(paidEmailOrder(email))).json()).toMatchObject({ duplicate: true })
      expect(send).toHaveBeenCalledTimes(1)
      const mail = send.mock.calls[0]![0]
      expect(mail).toMatchObject({ to: email, from: { name: 'Pulldemon', email: 'keys@pulld.dev' }, subject: 'Your Pulldemon license key' })
      expect(mail.text).toContain('Thanks for supporting Pulldemon.')
      expect(mail.html).toContain('https://pulld.dev/brand/mark-color.svg')
      expect(mail.html).toContain('Pulldemon</div>')
      expect(mail.text).toContain('PULLD_LICENSE_KEY')
      const key = mail.text.match(/pulld_lic_v1\.[\w-]+\.[\w-]+/)?.[0]
      expect(verifyPulldLicense(key, keys.publicKeyPem)).toMatchObject({ _tag: 'Ok', value: { tier: 'pro', hideBranding: true } })
      expect(mail.html).toContain(key)
      expect(mail.subject).not.toContain(key)
      expect(mail.html.match(/(?:href|src)="[^"]*"/g)?.join(' ')).not.toContain(key)
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it('makes a lost key again from the order number, also after the relay forgot the order', async () => {
    const db = new DatabaseSync(':memory:')
    const send = vi.fn(async (_mail: { text: string }) => ({ messageId: 'message-id' }))
    const relay = await checkoutRelay({ ...mailEnv, PULLD_LICENSE_EMAIL: { send } }, db)
    const mailedKey = (index: number) => send.mock.calls[index]![0].text.match(/pulld_lic_v1\.[\w-]+\.[\w-]+/)?.[0]
    const orders = () => db.prepare('SELECT order_id FROM license_deliveries').all().length
    stubStripe()
    try {
      await relay.request(paidEmailOrder())
      const lost = mailedKey(0)
      expect(orders()).toBe(1)

      const later = Date.now() + 91 * 24 * 60 * 60 * 1000
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later)
      await relay.alarm()
      expect(orders()).toBe(0)

      // By hand, with the number that Stripe shows for the order. relay/README.md has these lines.
      const sub = `order:${createHash('sha256').update('stripe:cs_test_mail').digest('hex')}`
      expect(signPulldLicense({ tier: 'pro', sub, hideBranding: true }, keys.privateKeyPem)).toEqual({ _tag: 'Ok', value: lost })

      // Or by the relay, when Stripe sends the order again.
      expect(await (await relay.request(paidEmailOrder())).json()).toMatchObject({ delivered: true })
      expect(mailedKey(1)).toBe(lost)
      clock.mockRestore()
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it('blocks overlapping sends until Cloudflare confirms the first delivery', async () => {
    const send = vi.fn(async () => {
      const pending = await relay.request(paidEmailOrder())
      expect(pending.status).toBe(503)
      return { messageId: 'message-id' }
    })
    const relay = await checkoutRelay({ ...mailEnv, PULLD_LICENSE_EMAIL: { send } })
    stubStripe()
    try {
      expect(await (await relay.request(paidEmailOrder())).json()).toMatchObject({ delivered: true })
      expect(send).toHaveBeenCalledTimes(1)
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each(['missing message ID', 'lost acknowledgement'])('holds an uncertain send across restarts (%s)', async (failure) => {
    const db = new DatabaseSync(':memory:')
    const send = vi.fn(async () => {
      if (failure === 'lost acknowledgement')
        throw new Error('provider details')
      return {}
    })
    const settings = { ...mailEnv, PULLD_LICENSE_EMAIL: { send } }
    const relay = await checkoutRelay(settings, db)
    stubStripe()
    try {
      const response = await relay.request(paidEmailOrder())
      expect(response.status).toBe(502)
      expect(await response.text()).not.toContain('provider details')
      const restarted = await checkoutRelay(settings, db)
      expect((await restarted.request(paidEmailOrder())).status).toBe(503)
      const switched = await checkoutRelay(linkEnv, db)
      expect((await switched.request(paidEmailOrder())).status).toBe(503)
      expect(send).toHaveBeenCalledTimes(1)
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it('retries a confirmed rate limit refusal', async () => {
    const send = vi.fn(async () => ({ messageId: 'message-id' }))
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { code: 'E_RATE_LIMIT_EXCEEDED' }))
    const relay = await checkoutRelay({ ...mailEnv, PULLD_LICENSE_EMAIL: { send } })
    stubStripe()
    try {
      expect((await relay.request(paidEmailOrder())).status).toBe(502)
      expect(await (await relay.request(paidEmailOrder())).json()).toMatchObject({ delivered: true })
      expect(send).toHaveBeenCalledTimes(2)
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each(['', 'buyer@example.org', 'orders@example.org,buyer@example.org'])('never sends sandbox mail to an unrelated buyer (%$)', async (email) => {
    const send = vi.fn(async () => ({ messageId: 'message-id' }))
    const relay = await checkoutRelay({ ...mailEnv, PULLD_LICENSE_EMAIL: { send } })
    stubStripe()
    try {
      expect((await relay.request(paidEmailOrder(email))).status).toBe(503)
      expect(send).not.toHaveBeenCalled()
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it('takes a Stripe sandbox payment through delayed confirmation, one delivery and offline verification', async () => {
    const relay = await checkoutRelay(linkEnv)
    const deliveries = new Map<string, string>()
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const target = new URL(url)
      requests.push(target.pathname)
      if (target.pathname === '/v1/payment_links/plink_abc') {
        expect(target.searchParams.getAll('expand[]')).toEqual(['line_items', 'optional_items'])
        return Response.json(link)
      }
      if (target.pathname === '/v1/checkout/sessions/cs_test_123/line_items')
        return Response.json({ has_more: false, data: [{ ...link.line_items.data[0], amount_total: 4900, amount_discount: 0 }] })
      if (url !== linkEnv.PULLD_LICENSE_DELIVERY_URL)
        throw new Error('Unexpected destination')
      const id = new Headers(init.headers).get('idempotency-key')
      if (!id)
        return new Response(null, { status: 400 })
      const prior = deliveries.get(id)
      if (!prior) {
        deliveries.set(id, String(init.body))
        // The receiver committed the order but lost the acknowledgement.
        return new Response(null, { status: 503 })
      }
      expect(init.body).toBe(prior)
      return new Response(null, { status: 204 })
    })
    function event(type: string, paid: boolean) {
      const object = { ...checkout, id: 'cs_test_123', livemode: false, payment_link: link.id, payment_status: paid ? 'paid' : 'unpaid' }
      const body = JSON.stringify({ type, data: { object } })
      const headers = signStripeHeaders({ body, secret: env.PULLD_LICENSE_WEBHOOK_SECRET, timestampSec: Math.floor(Date.now() / 1000) })
      return new Request('https://relay.example/webhooks/license', { method: 'POST', headers, body })
    }
    try {
      const response = await relay.checkout()
      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBe('https://pulld.dev')
      expect(await response.json()).toEqual({ url: link.url, currency: 'usd', unitAmount: 4900 })
      expect(await (await relay.checkout()).json()).toEqual({ url: link.url, currency: 'usd', unitAmount: 4900 })
      expect(await (await relay.request(event('checkout.session.completed', false))).json()).toMatchObject({ ignored: true })
      expect(deliveries.size).toBe(0)
      expect((await relay.request(event('checkout.session.async_payment_succeeded', true))).status).toBe(502)
      expect(await (await relay.request(event('checkout.session.async_payment_succeeded', true))).json()).toMatchObject({ delivered: true })
      expect(await (await relay.request(event('checkout.session.completed', true))).json()).toMatchObject({ duplicate: true })
      expect(requests).toEqual([
        '/v1/payment_links/plink_abc',
        '/v1/checkout/sessions/cs_test_123/line_items',
        '/pulld-licenses',
        '/v1/checkout/sessions/cs_test_123/line_items',
        '/pulld-licenses',
      ])
      expect(deliveries.size).toBe(1)
      const delivery = JSON.parse(deliveries.get('pulld-license:stripe:cs_test_123')!)
      expect(delivery.email).toBe(checkout.customer_details.email)
      expect(verifyPulldLicense(delivery.licenseKey, keys.publicKeyPem)).toMatchObject({ _tag: 'Ok', value: { hideBranding: true, tier: 'pro' } })
      expect(verifyPulldLicense(delivery.licenseKey)._tag).toBe('Err')
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each([
    { quantity: 2 },
    { price: { product: 'prod_pro', id: 'price_other' } },
    { amount_discount: 100 },
  ])('does not deliver a different purchase of the same product (%$)', async (overrides) => {
    const item = { ...link.line_items.data[0], amount_total: 4900, amount_discount: 0, ...overrides }
    const fetch = vi.fn(async () => Response.json({ has_more: false, data: [item] }))
    const response = await handleLicenseWebhook({
      request: signedOrder('stripe', { ...checkout, payment_link: link.id, livemode: false }),
      env: linkEnv,
      fetch,
    })
    expect(await response.json()).toMatchObject({ ignored: true })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    { livemode: true },
    { livemode: false, customer_details: null },
  ])('requests retry before issuing a key for an incomplete Stripe order (%$)', async (overrides) => {
    const relay = await checkoutRelay(linkEnv)
    const fetch = vi.fn(async () => stripeItems('prod_pro'))
    vi.stubGlobal('fetch', fetch)
    try {
      const request = signedOrder('stripe', { ...checkout, payment_link: link.id, ...overrides })
      expect((await relay.request(request)).status).toBe(503)
      expect(fetch).not.toHaveBeenCalled()
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each([
    { ...mailEnv },
    { ...mailEnv, PULLD_LICENSE_EMAIL: { send: vi.fn() }, PULLD_LICENSE_DELIVERY_METHOD: '' },
    { ...mailEnv, PULLD_LICENSE_EMAIL: { send: vi.fn() }, PULLD_LICENSE_DELIVERY_TOKEN: 'test' },
    { ...mailEnv, PULLD_LICENSE_EMAIL: { send: vi.fn() }, PULLD_LICENSE_DELIVERY_URL: env.PULLD_LICENSE_DELIVERY_URL },
    { ...mailEnv, PULLD_LICENSE_EMAIL: { send: vi.fn() }, PULLD_LICENSE_EMAIL_TEST_TO: '' },
    { PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID: '' },
    { PULLD_LICENSE_STRIPE_PRICE_ID: '' },
    { PULLD_LICENSE_WEBHOOK_SECRET: '' },
    { PULLD_LICENSE_SIGNING_KEY: '' },
    { PULLD_LICENSE_PUBLIC_KEY: generatePulldLicenseKeyPair().publicKeyPem },
    { PULLD_LICENSE_STRIPE_RESTRICTED_KEY: '' },
    { PULLD_LICENSE_STRIPE_RESTRICTED_KEY: 'rk_live_mock' },
    { PULLD_LICENSE_PRO_PRODUCT_ID: '' },
    { PULLD_LICENSE_TEAM_PRODUCT_ID: 'prod_pro' },
    { PULLD_LICENSE_DELIVERY_URL: 'http://delivery.example' },
  ])('withholds checkout before contacting Stripe for configuration %$', async (overrides) => {
    const relay = await checkoutRelay({ ...linkEnv, ...overrides })
    const fetch = vi.fn(async () => Response.json(link))
    vi.stubGlobal('fetch', fetch)
    try {
      expect(await (await relay.checkout()).json()).toEqual({ url: null })
      expect(fetch).not.toHaveBeenCalled()
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each([
    { active: false },
    { id: 'plink_other' },
    { livemode: true },
    { url: 'https://example.com' },
    { optional_items: [{ price: 'price_extra' }] },
    { line_items: { ...link.line_items, has_more: true } },
    { line_items: { has_more: false, data: [] } },
    { line_items: { has_more: false, data: [{ ...link.line_items.data[0], quantity: 2 }] } },
    { line_items: { has_more: false, data: [{ ...link.line_items.data[0], adjustable_quantity: { enabled: true } }] } },
    ...[{ id: 'price_other' }, { product: 'prod_other' }, { type: 'recurring' }, { unit_amount: 0 }].map(price => ({
      line_items: { has_more: false, data: [{ quantity: 1, adjustable_quantity: null, price: { ...link.line_items.data[0]!.price, ...price } }] },
    })),
  ])('withholds an ineligible payment link %j', async (overrides) => {
    const relay = await checkoutRelay(linkEnv)
    vi.stubGlobal('fetch', async () => Response.json({ ...link, ...overrides }))
    try {
      expect(await (await relay.checkout()).json()).toEqual({ url: null })
    }
    finally {
      vi.unstubAllGlobals()
      relay.close()
    }
  })

  it.each([
    [undefined, { tax_behavior: 'exclusive' }, false],
    [null, { tax_behavior: 'exclusive' }, false],
    [{ enabled: false }, { tax_behavior: 'exclusive' }, false],
    [{ enabled: 'true' }, { tax_behavior: 'exclusive' }, false],
    [{ enabled: true, excluded_countries: ['US'] }, { tax_behavior: 'exclusive' }, false],
    [{ enabled: true }, {}, false],
    [{ enabled: true }, { tax_behavior: 'unspecified' }, false],
    [{ enabled: true }, { tax_behavior: 'inclusive' }, false],
    [{ enabled: true }, { tax_behavior: 'exclusive', currency: 'aud' }, false],
    [{ enabled: true }, { tax_behavior: 'exclusive', unit_amount: 490 }, false],
    [{ enabled: true }, { tax_behavior: 'exclusive' }, true],
  ] as const)('requires managed payments and exclusive tax on the public relay (%#)', async (managed, price, eligible) => {
    const item = link.line_items.data[0]!
    const stripeLink = {
      ...link,
      managed_payments: managed,
      line_items: { has_more: false, data: [{ ...item, price: { ...item.price, ...price } }] },
    }
    vi.stubGlobal('fetch', async () => Response.json(stripeLink))
    const hosted = await checkoutRelay({ ...linkEnv, PULLD_PUBLIC_LICENSE_CHECKOUT: '1' })
    const custom = await checkoutRelay(linkEnv)
    try {
      const { currency, unit_amount: unitAmount } = stripeLink.line_items.data[0]!.price
      const checkout = { url: link.url, currency, unitAmount }
      expect(await (await custom.checkout()).json()).toEqual(checkout)
      const expected = eligible
        ? { ...checkout, managedPayments: true, taxBehavior: 'exclusive' }
        : { url: null }
      expect(await (await hosted.checkout()).json()).toEqual(expected)
      const canonical = await custom.request(new Request('https://relay.pulld.dev/license/checkout'))
      expect(await canonical.json()).toEqual(expected)
    }
    finally {
      vi.unstubAllGlobals()
      hosted.close()
      custom.close()
    }
  })
})
