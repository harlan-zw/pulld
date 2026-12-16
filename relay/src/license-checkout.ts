import type { Checkout, PublicCheckout } from './license-offer.ts'
import type { LicenseWebhookEnvLike } from './license-webhook.ts'
import { isPlainObject } from '../../src/types.ts'
import { licenseDelivery } from './license-delivery.ts'
import { isPaymentLink } from './license-offer.ts'
import { isLicenseWebhookEnabled, licenseProducts, stripeLicenseMode, stripeRead } from './license-webhook.ts'

interface VerifiedLink {
  checkout: Checkout
  publicCheckout: PublicCheckout | null
}

async function lookupPaymentLink(env: LicenseWebhookEnvLike): Promise<VerifiedLink | null> {
  const id = env.PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID?.trim()
  const key = env.PULLD_LICENSE_STRIPE_RESTRICTED_KEY?.trim()
  const priceId = env.PULLD_LICENSE_STRIPE_PRICE_ID?.trim()
  const product = licenseProducts(env)?.pro
  if (!id || !/^plink_[a-zA-Z0-9]+$/.test(id) || !priceId || !/^price_[a-zA-Z0-9]+$/.test(priceId)
    || !key || !product || !isLicenseWebhookEnabled(env)) {
    return null
  }

  const mode = stripeLicenseMode(env, key)
  if (!mode || licenseDelivery(env, mode)._tag === 'Err')
    return null
  const link = await stripeRead(`payment_links/${id}?expand[]=line_items&expand[]=optional_items`, key, globalThis.fetch)
  if (!isPlainObject(link) || link.id !== id || link.active !== true || link.livemode !== (mode === 'live')
    || link.allow_promotion_codes !== false || !isPaymentLink(link.url, mode)) {
    return null
  }
  if (link.optional_items !== null && !(Array.isArray(link.optional_items) && link.optional_items.length === 0))
    return null
  const items = link.line_items
  if (!isPlainObject(items) || items.has_more !== false || !Array.isArray(items.data) || items.data.length !== 1)
    return null
  const item: unknown = items.data[0]
  if (!isPlainObject(item) || item.quantity !== 1 || (item.adjustable_quantity !== null
    && !(isPlainObject(item.adjustable_quantity) && item.adjustable_quantity.enabled === false))) {
    return null
  }
  const price = item.price
  if (!isPlainObject(price) || price.id !== priceId || price.product !== product || typeof price.currency !== 'string' || price.active !== true || price.type !== 'one_time'
    || typeof price.unit_amount !== 'number' || !Number.isSafeInteger(price.unit_amount) || price.unit_amount <= 0) {
    return null
  }
  const checkout = { url: link.url, currency: price.currency, unitAmount: price.unit_amount }
  // The pinned Stripe version documents only enabled. Don't assume future restrictions apply worldwide.
  const managed = link.managed_payments
  const eligible = isPlainObject(managed) && managed.enabled === true && Object.keys(managed).length === 1
    && price.tax_behavior === 'exclusive' && price.currency === 'usd' && price.unit_amount === 4900
  return { checkout, publicCheckout: eligible ? { ...checkout, managedPayments: true, taxBehavior: 'exclusive' } : null }
}

export function checkoutResponse(checkout: Checkout | null): Response {
  return Response.json(checkout ?? { url: null }, {
    headers: { 'access-control-allow-origin': 'https://pulld.dev', 'cache-control': 'no-store' },
  })
}

// Collapse concurrent visits and failed lookups inside the single billing Durable Object.
export function createLicenseCheckout(env: LicenseWebhookEnvLike) {
  let cached: { expires: number, checkout: Promise<VerifiedLink | null> } | undefined
  return async (publicSite: boolean): Promise<Response> => {
    const now = Date.now()
    if (!cached || cached.expires <= now)
      cached = { expires: now + 60_000, checkout: lookupPaymentLink(env) }
    const link = await cached.checkout
    return checkoutResponse(link && (publicSite ? link.publicCheckout : link.checkout))
  }
}
