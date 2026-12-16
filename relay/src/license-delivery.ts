import type { PulldLicenseTier } from '../../src/license.ts'
import type { Result } from '../../src/types.ts'
import { createHash } from 'node:crypto'
import { err, isPlainObject, ok } from '../../src/types.ts'

export interface LicenseDeliveryEnv {
  PULLD_LICENSE_DELIVERY_URL?: string
  PULLD_LICENSE_DELIVERY_TOKEN?: string
  PULLD_LICENSE_RESEND_API_KEY?: string
  PULLD_LICENSE_RESEND_FROM?: string
}

type Delivery
  = | { _tag: 'Webhook', url: string, token: string }
    | { _tag: 'Resend', from: string, token: string }

// Only a single bare mailbox. Do not accept display names, lists or header separators.
function isMailbox(address: string): boolean {
  if (address.length > 254)
    return false
  const [local, domain, extra] = address.split('@')
  if (!local || !domain || extra !== undefined || !domain.includes('.'))
    return false
  return local.split('.').every(part => /^[\w!#$%&'*+/=?^`{|}~-]+$/.test(part))
    && domain.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
}

export function licenseDelivery(env: LicenseDeliveryEnv): Result<Delivery, string> {
  const url = env.PULLD_LICENSE_DELIVERY_URL?.trim()
  const token = env.PULLD_LICENSE_DELIVERY_TOKEN?.trim() ?? ''
  const apiKey = env.PULLD_LICENSE_RESEND_API_KEY?.trim()
  const from = env.PULLD_LICENSE_RESEND_FROM?.trim()
  if (apiKey || from) {
    if (url || token)
      return err('Choose either Resend or a license delivery endpoint.')
    if (!apiKey || !/^re_[\w-]+$/.test(apiKey) || !from || !isMailbox(from))
      return err('Configure a Resend API key and a verified sender address.')
    return ok({ _tag: 'Resend', from, token: apiKey })
  }
  if (!url)
    return err('License delivery endpoint is not configured.')
  let parsed: URL
  try {
    parsed = new URL(url)
  }
  catch {
    return err('License delivery endpoint URL is invalid.')
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password)
    return err('License delivery endpoint must use HTTPS.')
  return ok({ _tag: 'Webhook', url: parsed.toString(), token })
}

export interface DeliveryAttempt {
  fingerprint: string
  startedAt: number
}

export type ReserveDelivery = (dedupKey: string, attempt: DeliveryAttempt) => DeliveryAttempt

interface Order {
  email: string | null
  orderId: string
  tier: PulldLicenseTier
  licenseKey: string
}

// Allow a safety margin inside Resend's 24-hour idempotency window.
const MAIL_RETRY_WINDOW_SEC = 23 * 3600

export async function deliverLicense(
  delivery: Delivery,
  order: Order,
  options: {
    dedupKey: string
    mode: 'live' | 'test' | null
    now: number
    reserve: ReserveDelivery | undefined
    fetch: typeof globalThis.fetch
  },
): Promise<Result<void, string>> {
  const { dedupKey, mode, now, reserve } = options
  let url: string
  let body: string
  if (delivery._tag === 'Resend') {
    if (!reserve || !mode || order.tier !== 'pro')
      return err('Resend requires a Stripe Pro price and persistent delivery records.')
    if (!order.email || !isMailbox(order.email) || (mode === 'test' && order.email !== 'delivered@resend.dev'))
      return err('Check the Stripe buyer address before sending a license.')
    url = 'https://api.resend.com/emails'
    body = JSON.stringify({
      from: delivery.from,
      to: [order.email],
      subject: 'Your Pulld license key',
      text: [
        'Thanks for supporting Pulld.',
        'Save this key as PULLD_LICENSE_KEY where you publish reviews. Keep it private.',
        order.licenseKey,
        'The key removes the promotional link. The automated review disclosure stays visible.',
      ].join('\n\n'),
    })
  }
  else {
    url = delivery.url
    body = JSON.stringify(order)
  }

  if (reserve) {
    // Custom receivers own their retry policy. Never change delivery channels during a retry.
    const fingerprint = delivery._tag === 'Webhook' ? 'webhook' : createHash('sha256').update(body).digest('hex')
    const first = reserve(dedupKey, { fingerprint, startedAt: now })
    if (first.fingerprint !== fingerprint || (delivery._tag === 'Resend' && now - first.startedAt >= MAIL_RETRY_WINDOW_SEC))
      return err('Reconcile the earlier license delivery before retrying this order.')
  }

  const response = await options.fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'idempotency-key': `pulld-license:${dedupKey}`,
      ...(delivery.token ? { authorization: `Bearer ${delivery.token}` } : {}),
    },
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  if (delivery._tag === 'Resend' && response.ok) {
    const data: unknown = await response.json()
    if (!isPlainObject(data) || typeof data.id !== 'string' || !data.id.trim())
      throw new Error('Missing Resend message ID.')
  }
  else {
    await response.body?.cancel().catch(() => {
      // Only the custom receiver's HTTP status matters. Discard its body without logging it.
    })
    if (!response.ok)
      throw new Error('License delivery failed.')
  }
  return ok(undefined)
}
