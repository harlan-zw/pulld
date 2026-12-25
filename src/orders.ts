import type { Line } from './cart.ts'
import { cartTotal } from './cart.ts'
import { amountToCharge } from './checkout.ts'

export type OrderState = 'open' | 'paid' | 'sent' | 'cancelled'

export interface Order {
  id: string
  customer: string
  lines: readonly Line[]
  /** The coupon in percent, from 0 to 100. */
  coupon: number
  state: OrderState
}

/** The states that an order can go to from each state. */
const NEXT: Record<OrderState, readonly OrderState[]> = {
  open: ['paid', 'cancelled'],
  paid: ['sent', 'cancelled'],
  sent: [],
  cancelled: [],
}

/** The cents that the customer pays for this order. */
export function orderTotal(order: Order): number {
  return amountToCharge(cartTotal(order.lines), order.coupon)
}

/** Moves an order to its next state. An order that is sent or cancelled stays as it is. */
export function moveOrder(order: Order, state: OrderState): Order {
  if (!NEXT[order.state].includes(state))
    throw new Error(`An order that is ${order.state} cannot become ${state}.`)
  return { ...order, state }
}

/** The orders of one customer, the most expensive one first. */
export function ordersOf(orders: readonly Order[], customer: string): Order[] {
  return orders.filter(order => order.customer === customer).toSorted((a, b) => orderTotal(b) - orderTotal(a))
}

/** The cents that the shop has earned. An order counts after somebody paid it. */
export function revenue(orders: readonly Order[]): number {
  return orders
    .filter(({ state }) => state === 'paid' || state === 'sent')
    .reduce((sum, order) => sum + orderTotal(order), 0)
}

/** How many orders are in each state. */
export function countByState(orders: readonly Order[]): Record<OrderState, number> {
  const count: Record<OrderState, number> = { open: 0, paid: 0, sent: 0, cancelled: 0 }
  for (const { state } of orders)
    count[state]++
  return count
}

/** The orders that wait for a payment. */
export function openOrders(orders: readonly Order[]): Order[] {
  return orders.filter(({ state }) => state === 'open')
}
