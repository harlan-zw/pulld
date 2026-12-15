import { describe, expect, it } from 'vitest'
import { liveCheckoutUrl } from '../relay/src/license-offer.ts'

describe('license card', () => {
  const checkout = { url: 'https://buy.stripe.com/abc123', currency: 'usd', unitAmount: 4900 }
  it('offers a live Stripe link at the approved price', () => {
    expect(liveCheckoutUrl(checkout)).toBe(checkout.url)
  })
  it.each([
    undefined,
    null,
    { url: null },
    { url: checkout.url },
    { ...checkout, unitAmount: 490 },
    { ...checkout, currency: 'aud' },
    { ...checkout, url: 'https://buy.stripe.com/test_abc123' },
    { ...checkout, url: 'https://buy.stripe.com/abc123?override=true' },
    { ...checkout, url: 'https://another.example/abc123' },
    { ...checkout, url: 'http://buy.stripe.com/abc123' },
  ])('hides unavailable or ineligible checkouts (%$)', (response) => {
    expect(liveCheckoutUrl(response)).toBeNull()
  })
})
