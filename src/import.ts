import { readFile } from 'node:fs/promises'
import { cartTotal } from './cart.ts'

interface Order { id: string, lines: { price: number, quantity: number }[] }

/** The value of all orders in cents, from the file that our own till program writes at closing time. */
export async function valueOfOrders(file: string): Promise<number> {
  const orders = JSON.parse(await readFile(file, 'utf8')) as Order[]
  return orders.reduce((sum, order) => sum + cartTotal(order.lines), 0)
}
