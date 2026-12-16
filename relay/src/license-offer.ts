// Shared by the static website and relay. Keep this module browser-safe.
export interface Checkout {
  url: string
  currency: string
  unitAmount: number
}

export interface PublicCheckout extends Checkout {
  managedPayments: true
  taxBehavior: 'exclusive'
}

export function isPaymentLink(url: unknown, mode: 'live' | 'test'): url is string {
  const pattern = mode === 'live' ? /^https:\/\/buy\.stripe\.com\/[a-z0-9]+$/i : /^https:\/\/buy\.stripe\.com\/test_[a-z0-9]+$/i
  return typeof url === 'string' && pattern.test(url)
}

// The public site never links to sandbox checkouts, including a misconfigured relay.
export function liveCheckoutUrl(response: unknown): string | null {
  if (!response || typeof response !== 'object' || !('url' in response))
    return null
  if (!('managedPayments' in response) || response.managedPayments !== true || !('taxBehavior' in response) || response.taxBehavior !== 'exclusive')
    return null
  if (!('currency' in response) || response.currency !== 'usd' || !('unitAmount' in response) || response.unitAmount !== 4900)
    return null
  const { url } = response
  return isPaymentLink(url, 'live') ? url : null
}
