import { readFile } from 'node:fs/promises'

/** The price of a product in cents, from a file that our price program writes. Undefined when we do not sell it. */
export async function readPrice(file: string, sku: string): Promise<number | undefined> {
  const prices = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>
  return prices[sku]
}
