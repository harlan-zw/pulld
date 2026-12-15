// The public site never links to sandbox checkouts, including a misconfigured relay.
export function liveCheckoutUrl(response: unknown): string | null {
  if (!response || typeof response !== 'object' || !('url' in response))
    return null
  if (!('currency' in response) || response.currency !== 'usd' || !('unitAmount' in response) || response.unitAmount !== 4900)
    return null
  const { url } = response
  return typeof url === 'string' && /^https:\/\/buy\.stripe\.com\/[a-z0-9]+$/i.test(url) ? url : null
}
