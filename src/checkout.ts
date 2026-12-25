/** Takes a coupon of 1 to 100 percent off a total in cents. Returns whole cents. */
export function withCoupon(total: number, percentOff: number): number {
  return Math.round(total - total * percentOff / 100)
}

/** The cents that a customer pays for an order: the total of the cart, minus the coupon. */
export function amountToCharge(total: number, percentOff = 0): number {
  return percentOff > 0 ? withCoupon(total, percentOff) : total
}
