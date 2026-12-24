import type { Line } from './cart.ts'
import { cartTotal } from './cart.ts'

export interface Coupon { code: string, percentOff: number }

/** Takes a coupon of 1 to 100 percent off the total of a cart. Returns cents. */
export function totalWithCoupon(lines: readonly Line[], coupon: Coupon): number {
  const total = cartTotal(lines)
  return total - Math.round(total * coupon.percentOff / 100)
}

/** The code that a person types, without spaces around it. */
export function cleanCode(code: string): string {
  return code.trim()
}
