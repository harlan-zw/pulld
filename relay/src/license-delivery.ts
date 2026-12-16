import type { PulldLicenseTier } from '../../src/license.ts'
import type { Result } from '../../src/types.ts'
import { err, ok } from '../../src/types.ts'

export interface LicenseDeliveryEnv {
  PULLD_LICENSE_DELIVERY_URL?: string
  PULLD_LICENSE_DELIVERY_TOKEN?: string
  PULLD_LICENSE_DELIVERY_METHOD?: string
  PULLD_LICENSE_EMAIL_TEST_TO?: string
  PULLD_LICENSE_EMAIL?: { send: (message: ReturnType<typeof licenseEmail>) => Promise<{ messageId: string }> }
}

type Delivery
  = | { _tag: 'Webhook', url: string, token: string }
    | { _tag: 'Email', binding: NonNullable<LicenseDeliveryEnv['PULLD_LICENSE_EMAIL']>, testTo: string }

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

export function licenseDelivery(env: LicenseDeliveryEnv, mode: 'live' | 'test' | null): Result<Delivery, string> {
  const url = env.PULLD_LICENSE_DELIVERY_URL?.trim()
  const token = env.PULLD_LICENSE_DELIVERY_TOKEN?.trim() ?? ''
  const method = env.PULLD_LICENSE_DELIVERY_METHOD?.trim()
  if (method) {
    const binding = env.PULLD_LICENSE_EMAIL
    const testTo = env.PULLD_LICENSE_EMAIL_TEST_TO?.trim() ?? ''
    if (method !== 'cloudflare' || !binding || typeof binding.send !== 'function' || url || token)
      return err('Check the Cloudflare Email binding and remove custom delivery settings.')
    if (!mode || (mode === 'test' ? !isMailbox(testTo) : testTo !== ''))
      return err('Check the Stripe price and sandbox recipient settings.')
    return ok({ _tag: 'Email', binding, testTo })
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

export interface DeliveryAttempts {
  reserve: (dedupKey: string, channel: Delivery['_tag'], now: number) => Promise<boolean>
  release: (dedupKey: string) => void
}

interface Order {
  email: string | null
  orderId: string
  tier: PulldLicenseTier
  licenseKey: string
}

function licenseEmail(to: string, key: string) {
  const intro = 'Thanks for supporting Pulldemon. Your key removes the promotional link from review summaries.'
  const note = 'Keep your key private. The automated review disclosure stays visible.'
  return {
    from: { name: 'Pulldemon', email: 'keys@pulld.dev' },
    to,
    subject: 'Your Pulldemon license key',
    text: [intro, 'Save this key as PULLD_LICENSE_KEY where you publish reviews.', key, note].join('\n\n'),
    // The signer emits only the fixed prefix and base64url segments. Never interpolate order fields.
    html: `<div style="max-width:540px;margin:auto;padding:28px;font:16px/1.5 Arial,sans-serif;color:#171717;background:#fff">
      <div style="font-size:22px;font-weight:bold"><img src="https://pulld.dev/brand/mark-color.svg" alt="Pulldemon" width="36" height="36" style="vertical-align:middle"> Pulldemon</div>
      <h1 style="font-size:26px">Your license key</h1>
      <p>${intro}</p>
      <p>Save this key as <code>PULLD_LICENSE_KEY</code> where you publish reviews.</p>
      <div style="padding:16px;background:#171717;border-top:4px solid #f4c224;color:#fff;font:14px/1.6 monospace;word-break:break-all">${key}</div>
      <p style="font-size:14px">${note}</p>
    </div>`,
  }
}

export async function deliverLicense(
  delivery: Delivery,
  order: Order,
  options: {
    dedupKey: string
    now: number
    attempts: DeliveryAttempts | undefined
    fetch: typeof globalThis.fetch
  },
): Promise<Result<void, string>> {
  const { dedupKey, now, attempts } = options
  const pending = err('Reconcile the earlier license delivery before retrying this order.')
  if (delivery._tag === 'Email') {
    if (!attempts || order.tier !== 'pro')
      return err('Cloudflare Email requires Stripe Pro and persistent delivery records.')
    if (!order.email || !isMailbox(order.email) || (delivery.testTo && order.email !== delivery.testTo))
      return err('Check the Stripe buyer address before sending a license.')
    if (!await attempts.reserve(dedupKey, delivery._tag, now))
      return pending
    try {
      const result = await delivery.binding.send(licenseEmail(order.email, order.licenseKey))
      if (typeof result?.messageId !== 'string' || !result.messageId.trim())
        throw new Error('Missing Cloudflare message ID.')
    }
    catch (cause) {
      // Only a definitive pre-send refusal permits a retry. A lost acknowledgement stays reserved.
      if (cause instanceof Error && 'code' in cause && (
        cause.code === 'E_RATE_LIMIT_EXCEEDED' || cause.code === 'E_DAILY_LIMIT_EXCEEDED' || cause.code === 'E_EMAIL_SENDING_NOT_READY'
      )) {
        attempts.release(dedupKey)
      }
      throw cause
    }
    return ok(undefined)
  }

  if (attempts && !await attempts.reserve(dedupKey, delivery._tag, now))
    return pending
  const response = await options.fetch(delivery.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'idempotency-key': `pulld-license:${dedupKey}`,
      ...(delivery.token ? { authorization: `Bearer ${delivery.token}` } : {}),
    },
    body: JSON.stringify(order),
    redirect: 'manual',
    signal: AbortSignal.timeout(10000),
  })
  await response.body?.cancel().catch(() => {
    // Only the custom receiver's HTTP status matters. Discard its body without logging it.
  })
  if (!response.ok)
    throw new Error('License delivery failed.')
  return ok(undefined)
}
