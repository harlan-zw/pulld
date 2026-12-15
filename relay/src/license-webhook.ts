import type { PulldLicenseTier } from '../../src/license.ts'
import type { Result } from '../../src/types.ts'
import { Buffer } from 'node:buffer'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { signPulldLicense, verifyPulldLicense } from '../../src/license.ts'
import { err, isPlainObject, ok } from '../../src/types.ts'

export type LicenseWebhookProvider = 'polar' | 'stripe'

export interface LicenseWebhookEnvLike {
  PULLD_LICENSE_PUBLIC_KEY?: string
  PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID?: string
  PULLD_LICENSE_STRIPE_PRICE_ID?: string
  PULLD_LICENSE_SIGNING_KEY?: string
  PULLD_LICENSE_WEBHOOK_SECRET?: string
  PULLD_LICENSE_PRO_PRODUCT_ID?: string
  PULLD_LICENSE_TEAM_PRODUCT_ID?: string
  PULLD_LICENSE_STRIPE_RESTRICTED_KEY?: string
  PULLD_LICENSE_DELIVERY_URL?: string
  PULLD_LICENSE_DELIVERY_TOKEN?: string
}

export interface LicenseDeliveryRecord {
  dedupKey: string
  provider: LicenseWebhookProvider
  orderId: string
  tier: PulldLicenseTier
  deliveredAt: number
}

export interface LicenseWebhookDedupStore {
  deliveredTier: (dedupKey: string) => PulldLicenseTier | undefined
  markDelivered: (record: LicenseDeliveryRecord) => void
}

const MAX_LICENSE_WEBHOOK_BODY_BYTES = 1024 * 1024
const REPLAY_WINDOW_SEC = 300
const HEX_64_PATTERN = /^[0-9a-f]{64}$/i
const BASE64_PATTERN = /^[a-z0-9+/]+=*$/i
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_PATTERN = /[\u0000-\u001F\u007F]/

const textDecoder = new TextDecoder()

function jsonResponse(body: Record<string, unknown>, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  })
}

function errorResponse(status: number, code: string, message: string, extraHeaders?: Record<string, string>): Response {
  return jsonResponse({ ok: false, error: { code, message } }, status, extraHeaders)
}

/**
 * Returns true only when BOTH the Ed25519 signing key and webhook verification secret are configured.
 * When disabled, `POST /webhooks/license` returns 404.
 */
export function isLicenseWebhookEnabled(env: LicenseWebhookEnvLike): boolean {
  return Boolean(env.PULLD_LICENSE_SIGNING_KEY?.trim() && env.PULLD_LICENSE_WEBHOOK_SECRET?.trim())
}

function parseTimestampSec(raw: string | null): number | null {
  if (!raw)
    return null
  const trimmed = raw.trim()
  if (!/^\d{1,12}$/.test(trimmed))
    return null
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

function isWithinReplayWindow(timestampSec: number, nowSec: number): boolean {
  return Math.abs(nowSec - timestampSec) <= REPLAY_WINDOW_SEC
}

function decodePolarSecretBytes(secret: string): Buffer | null {
  const trimmed = secret.trim()
  if (trimmed.length === 0)
    return null
  if (trimmed.startsWith('whsec_')) {
    const encoded = trimmed.slice('whsec_'.length)
    if (encoded.length === 0 || !BASE64_PATTERN.test(encoded))
      return null
    const decoded = Buffer.from(encoded, 'base64')
    return decoded.byteLength > 0 ? decoded : null
  }
  return Buffer.from(trimmed, 'utf8')
}

/**
 * Verifies a Polar Standard Webhooks signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 * using constant-time HMAC-SHA256 comparison and a 5-minute replay window.
 */
export function verifyPolarWebhookSignature(options: {
  payload: Uint8Array
  headers: Headers
  secret: string
  nowSec?: number
}): boolean {
  const webhookId = options.headers.get('webhook-id')?.trim() ?? ''
  const rawTimestamp = options.headers.get('webhook-timestamp')
  const rawSignature = options.headers.get('webhook-signature')?.trim() ?? ''
  if (!webhookId || !rawSignature)
    return false

  const timestampSec = parseTimestampSec(rawTimestamp)
  const now = options.nowSec ?? Math.floor(Date.now() / 1000)
  if (timestampSec === null || !isWithinReplayWindow(timestampSec, now))
    return false

  const keyBytes = decodePolarSecretBytes(options.secret)
  if (!keyBytes)
    return false

  const signedPayload = `${webhookId}.${timestampSec}.${textDecoder.decode(options.payload)}`
  const expected = createHmac('sha256', keyBytes).update(signedPayload, 'utf8').digest()

  let matched = false
  for (const part of rawSignature.split(/\s+/)) {
    const commaIdx = part.indexOf(',')
    if (commaIdx <= 0)
      continue
    const version = part.slice(0, commaIdx)
    const encodedSig = part.slice(commaIdx + 1)
    if (version !== 'v1' || encodedSig.length === 0 || !BASE64_PATTERN.test(encodedSig))
      continue
    const candidate = Buffer.from(encodedSig, 'base64')
    if (candidate.byteLength === expected.byteLength && timingSafeEqual(expected, candidate))
      matched = true
  }
  return matched
}

/**
 * Verifies a Stripe `stripe-signature` header (`t=...,v1=...`) using constant-time HMAC-SHA256
 * comparison and a 5-minute replay window.
 */
export function verifyStripeWebhookSignature(options: {
  payload: Uint8Array
  signatureHeader: string | null
  secret: string
  nowSec?: number
}): boolean {
  const header = options.signatureHeader?.trim() ?? ''
  const secret = options.secret.trim()
  if (!header || !secret)
    return false

  let rawTimestamp: string | null = null
  const v1Candidates: string[] = []
  for (const segment of header.split(',')) {
    const eqIdx = segment.indexOf('=')
    if (eqIdx <= 0)
      continue
    const key = segment.slice(0, eqIdx).trim()
    const value = segment.slice(eqIdx + 1).trim()
    if (key === 't') {
      if (rawTimestamp !== null)
        return false
      rawTimestamp = value
    }
    else if (key === 'v1' && HEX_64_PATTERN.test(value)) {
      v1Candidates.push(value)
    }
  }

  if (v1Candidates.length === 0)
    return false

  const timestampSec = parseTimestampSec(rawTimestamp)
  const now = options.nowSec ?? Math.floor(Date.now() / 1000)
  if (timestampSec === null || !isWithinReplayWindow(timestampSec, now))
    return false

  const signedPayload = `${timestampSec}.${textDecoder.decode(options.payload)}`
  const expected = createHmac('sha256', Buffer.from(secret, 'utf8')).update(signedPayload, 'utf8').digest()

  let matched = false
  for (const hexSig of v1Candidates) {
    const candidate = Buffer.from(hexSig, 'hex')
    if (candidate.byteLength === expected.byteLength && timingSafeEqual(expected, candidate))
      matched = true
  }
  return matched
}

async function readBoundedBytes(
  request: Request,
  maxBytes: number,
): Promise<Result<Uint8Array, { _tag: 'PayloadTooLarge' } | { _tag: 'ReadFailed', message: string }>> {
  const declared = Number(request.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxBytes)
    return err({ _tag: 'PayloadTooLarge' })

  if (!request.body)
    return ok(new Uint8Array(0))

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done)
        break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
          // Body already exceeded max size; cancel errors cannot change the 413 outcome.
        })
        return err({ _tag: 'PayloadTooLarge' })
      }
      chunks.push(next.value)
    }
  }
  catch (cause) {
    return err({ _tag: 'ReadFailed', message: cause instanceof Error ? cause.message : 'Failed to read request body.' })
  }
  finally {
    reader.releaseLock()
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return ok(out)
}

function readCleanString(value: unknown, maxLen = 256): string | undefined {
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen || CONTROL_CHARS_PATTERN.test(trimmed))
    return undefined
  return trimmed
}

function positiveAmount(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function licenseProducts(env: LicenseWebhookEnvLike) {
  const pro = readCleanString(env.PULLD_LICENSE_PRO_PRODUCT_ID)
  const team = readCleanString(env.PULLD_LICENSE_TEAM_PRODUCT_ID)
  if (pro === team
    || (env.PULLD_LICENSE_PRO_PRODUCT_ID !== undefined && !pro)
    || (env.PULLD_LICENSE_TEAM_PRODUCT_ID !== undefined && !team)) {
    return null
  }
  return { pro, team }
}

// Live sales require the key shipped in the CLI. A sandbox must use a separate pair.
export function stripeLicenseMode(env: LicenseWebhookEnvLike, key: string): 'live' | 'test' | null {
  // An expired probe exercises the same key formats and algorithms as real licenses.
  const probe = signPulldLicense({ tier: 'pro', sub: 'checkout', hideBranding: true, exp: 1 }, env.PULLD_LICENSE_SIGNING_KEY ?? '')
  if (probe._tag === 'Err')
    return null
  if (verifyPulldLicense(probe.value, undefined, 0)._tag === 'Ok')
    return key.startsWith('rk_live_') ? 'live' : null
  if (key.startsWith('rk_test_') && verifyPulldLicense(probe.value, env.PULLD_LICENSE_PUBLIC_KEY, 0)._tag === 'Ok')
    return 'test'
  return null
}

export async function stripeRead(path: string, key: string, fetchFn: typeof globalThis.fetch): Promise<unknown> {
  try {
    const response = await fetchFn(`https://api.stripe.com/v1/${path}`, {
      headers: { 'authorization': `Bearer ${key}`, 'stripe-version': '2026-08-26.dahlia' },
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      return null
    }
    return await response.json()
  }
  catch {
    // Unavailable data suppresses checkout. Paid events return 502 for retry.
    return null
  }
}

// Checkout events do not include the full list of purchases. Accept only a single paid product.
async function loadStripeProduct(orderId: string, key: string, fetchFn: typeof globalThis.fetch, pro: string | undefined, priceId: string | undefined): Promise<Result<string | null, string>> {
  const failed = err('Could not verify Stripe checkout items.')
  const items = await stripeRead(`checkout/sessions/${encodeURIComponent(orderId)}/line_items?limit=2`, key, fetchFn)
  if (!isPlainObject(items) || !Array.isArray(items.data) || typeof items.has_more !== 'boolean')
    return failed
  if (items.has_more || items.data.length !== 1)
    return ok(null)
  const item: unknown = items.data[0]
  if (!isPlainObject(item) || !isPlainObject(item.price) || typeof item.price.product !== 'string')
    return failed
  if (priceId && item.price.product === pro && (item.price.id !== priceId || item.quantity !== 1
    || item.amount_discount !== 0 || item.price.type !== 'one_time')) {
    return ok(null)
  }
  return ok(positiveAmount(item.amount_total) ? item.price.product : null)
}

type ParsedPaidOrder
  = | { _tag: 'Ignore', provider: LicenseWebhookProvider, eventType: string, reason?: string }
    | { _tag: 'PaidOrder', provider: 'polar', orderId: string, email?: string, productId: string }
    | { _tag: 'PaidOrder', provider: 'stripe', orderId: string, livemode: unknown, email?: string }
    | { _tag: 'Invalid', message: string }

function parsePolarEvent(payload: Record<string, unknown>): ParsedPaidOrder {
  const eventType = readCleanString(payload.type, 128) ?? ''
  if (eventType !== 'order.paid')
    return { _tag: 'Ignore', provider: 'polar', eventType }

  const data = isPlainObject(payload.data) ? payload.data : null
  if (!data)
    return { _tag: 'Invalid', message: 'Polar order.paid payload is missing data object.' }

  const orderId = readCleanString(data.id, 256)
  if (!orderId)
    return { _tag: 'Invalid', message: 'Polar order.paid payload is missing valid data.id.' }

  if (data.paid !== true || !positiveAmount(data.total_amount) || data.subscription_id !== null || typeof data.product_id !== 'string')
    return { _tag: 'Ignore', provider: 'polar', eventType, reason: 'ineligible_order' }

  const customer = isPlainObject(data.customer) ? data.customer : null
  const user = isPlainObject(data.user) ? data.user : null
  const email = readCleanString(customer?.email, 256)
    ?? readCleanString(user?.email, 256)
    ?? readCleanString(data.billing_email, 256)

  return {
    _tag: 'PaidOrder',
    provider: 'polar',
    orderId,
    ...(email ? { email } : {}),
    productId: data.product_id,
  }
}

function parseStripeEvent(payload: Record<string, unknown>): ParsedPaidOrder {
  const eventType = readCleanString(payload.type, 128) ?? ''
  if (eventType !== 'checkout.session.completed' && eventType !== 'checkout.session.async_payment_succeeded')
    return { _tag: 'Ignore', provider: 'stripe', eventType }

  const data = isPlainObject(payload.data) ? payload.data : null
  const session = data && isPlainObject(data.object) ? data.object : null
  if (!session)
    return { _tag: 'Invalid', message: 'Stripe checkout.session.completed payload is missing data.object.' }

  if (session.payment_status !== 'paid' || !positiveAmount(session.amount_total))
    return { _tag: 'Ignore', provider: 'stripe', eventType, reason: 'unpaid' }
  if (session.mode !== 'payment')
    return { _tag: 'Ignore', provider: 'stripe', eventType, reason: 'ineligible_order' }

  const orderId = readCleanString(session.id, 256)
  if (!orderId)
    return { _tag: 'Invalid', message: 'Stripe checkout.session.completed payload is missing valid session id.' }

  const customerDetails = isPlainObject(session.customer_details) ? session.customer_details : null
  const email = readCleanString(customerDetails?.email, 256)
    ?? readCleanString(session.customer_email, 256)

  return {
    _tag: 'PaidOrder',
    provider: 'stripe',
    livemode: session.livemode,
    orderId,
    ...(email ? { email } : {}),
  }
}

function detectProvider(headers: Headers): LicenseWebhookProvider | null {
  if (headers.has('webhook-signature') || (headers.has('webhook-id') && headers.has('webhook-timestamp')))
    return 'polar'
  if (headers.has('stripe-signature'))
    return 'stripe'
  return null
}

export function parseDeliveryUrl(raw: string | undefined): Result<string, string> {
  const trimmed = raw?.trim() ?? ''
  if (trimmed.length === 0)
    return err('License delivery endpoint is not configured.')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  }
  catch {
    return err('License delivery endpoint URL is invalid.')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    return err('License delivery endpoint must use HTTPS.')
  return ok(parsed.toString())
}

/**
 * Handles `POST /webhooks/license`: verifies Polar (Standard Webhooks) or Stripe webhook signatures,
 * mints an offline-verifiable `pulld_lic_v1` Ed25519 license key on paid orders, and delivers it
 * to `PULLD_LICENSE_DELIVERY_URL`. Fails closed with 503 if delivery URL is unset and 502 if
 * delivery fails so the billing provider retries automatically. Never returns or logs raw license keys.
 */
export async function handleLicenseWebhook(options: {
  request: Request
  env: LicenseWebhookEnvLike
  dedup?: LicenseWebhookDedupStore
  fetch?: typeof globalThis.fetch
  nowSec?: () => number
}): Promise<Response> {
  if (!isLicenseWebhookEnabled(options.env))
    return errorResponse(404, 'not_found', 'Not found.')

  if (options.request.method !== 'POST')
    return errorResponse(405, 'method_not_allowed', 'Method not allowed.', { allow: 'POST' })

  const provider = detectProvider(options.request.headers)
  if (!provider)
    return errorResponse(401, 'authentication_error', 'Missing webhook signature headers.')

  const bodyResult = await readBoundedBytes(options.request, MAX_LICENSE_WEBHOOK_BODY_BYTES)
  if (bodyResult._tag === 'Err') {
    if (bodyResult.error._tag === 'PayloadTooLarge')
      return errorResponse(413, 'payload_too_large', 'Webhook payload exceeds 1 MiB limit.')
    return errorResponse(400, 'invalid_request_error', bodyResult.error.message)
  }

  const now = options.nowSec ? options.nowSec() : Math.floor(Date.now() / 1000)
  const webhookSecret = options.env.PULLD_LICENSE_WEBHOOK_SECRET!.trim()
  const signatureValid = provider === 'polar'
    ? verifyPolarWebhookSignature({
        payload: bodyResult.value,
        headers: options.request.headers,
        secret: webhookSecret,
        nowSec: now,
      })
    : verifyStripeWebhookSignature({
        payload: bodyResult.value,
        signatureHeader: options.request.headers.get('stripe-signature'),
        secret: webhookSecret,
        nowSec: now,
      })

  if (!signatureValid)
    return errorResponse(401, 'authentication_error', 'Invalid or expired webhook signature.')

  let rawJson: unknown
  try {
    rawJson = JSON.parse(textDecoder.decode(bodyResult.value))
  }
  catch {
    return errorResponse(400, 'invalid_request_error', 'Webhook body must be valid JSON.')
  }
  if (!isPlainObject(rawJson))
    return errorResponse(400, 'invalid_request_error', 'Webhook body must be a JSON object.')

  const parsed = provider === 'polar' ? parsePolarEvent(rawJson) : parseStripeEvent(rawJson)
  if (parsed._tag === 'Invalid')
    return errorResponse(400, 'invalid_request_error', parsed.message)

  if (parsed._tag === 'Ignore') {
    return jsonResponse({
      ok: true,
      ignored: true,
      provider: parsed.provider,
      eventType: parsed.eventType,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
    }, 200)
  }

  const dedupKey = `${parsed.provider}:${parsed.orderId}`
  const deliveredTier = options.dedup?.deliveredTier(dedupKey)
  if (deliveredTier) {
    return jsonResponse({
      ok: true,
      duplicate: true,
      provider: parsed.provider,
      orderId: parsed.orderId,
      tier: deliveredTier,
    }, 200)
  }

  const products = licenseProducts(options.env)
  if (!products)
    return errorResponse(503, 'configuration_error', 'Configure a distinct product ID for each license tier you sell.')
  const { pro, team } = products

  const fetchFn = options.fetch ?? globalThis.fetch
  let productId: string | null
  if (parsed.provider === 'stripe') {
    const key = options.env.PULLD_LICENSE_STRIPE_RESTRICTED_KEY?.trim()
    if (!key)
      return errorResponse(503, 'configuration_error', 'Configure a restricted Stripe key to read Checkout Sessions.')
    const priceId = options.env.PULLD_LICENSE_STRIPE_PRICE_ID?.trim()
    if (options.env.PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID?.trim() || priceId) {
      if (!priceId || !/^price_[a-zA-Z0-9]+$/.test(priceId))
        return errorResponse(503, 'configuration_error', 'Configure the one-time Stripe price ID.')
      if (!parsed.email)
        return errorResponse(503, 'delivery_error', 'Stripe Checkout must supply a buyer email for license delivery.')
      const mode = stripeLicenseMode(options.env, key)
      if (!mode || parsed.livemode !== (mode === 'live'))
        return errorResponse(503, 'configuration_error', 'Check the Stripe mode and license signing key.')
    }
    const product = await loadStripeProduct(parsed.orderId, key, fetchFn, pro, priceId)
    if (product._tag === 'Err')
      return errorResponse(502, 'product_lookup_error', product.error)
    productId = product.value
  }
  else {
    productId = parsed.productId
  }
  const tier = productId === pro ? 'pro' : productId === team ? 'team' : null
  if (!tier)
    return jsonResponse({ ok: true, ignored: true, provider: parsed.provider, reason: 'ineligible_product' }, 200)

  const deliveryUrlRes = parseDeliveryUrl(options.env.PULLD_LICENSE_DELIVERY_URL)
  if (deliveryUrlRes._tag === 'Err')
    return errorResponse(503, 'configuration_error', deliveryUrlRes.error)

  const signed = signPulldLicense(
    {
      tier,
      // The signed payload is readable. Keep buyer details in the delivery request.
      sub: `order:${createHash('sha256').update(dedupKey).digest('hex')}`,
      hideBranding: true,
    },
    options.env.PULLD_LICENSE_SIGNING_KEY!.trim(),
  )
  if (signed._tag === 'Err')
    return errorResponse(503, 'configuration_error', 'License signing key is invalid.')

  const deliveryToken = options.env.PULLD_LICENSE_DELIVERY_TOKEN?.trim()
  let deliveryRes: Response
  try {
    deliveryRes = await fetchFn(deliveryUrlRes.value, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'idempotency-key': `pulld-license:${dedupKey}`,
        ...(deliveryToken ? { authorization: `Bearer ${deliveryToken}` } : {}),
      },
      body: JSON.stringify({
        email: parsed.email ?? null,
        orderId: parsed.orderId,
        tier,
        licenseKey: signed.value,
      }),
      redirect: 'manual',
    })
  }
  catch {
    return errorResponse(502, 'delivery_error', 'License delivery failed.')
  }

  await deliveryRes.body?.cancel().catch(() => {
    // Discard delivery response body; never reflect or log it in case it echoes licenseKey.
  })

  if (!deliveryRes.ok)
    return errorResponse(502, 'delivery_error', 'License delivery failed.')

  options.dedup?.markDelivered({
    dedupKey,
    provider: parsed.provider,
    orderId: parsed.orderId,
    tier,
    deliveredAt: now * 1000,
  })

  return jsonResponse({
    ok: true,
    delivered: true,
    provider: parsed.provider,
    orderId: parsed.orderId,
    tier,
  }, 200)
}
