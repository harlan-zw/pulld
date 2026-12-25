import { readFile } from 'node:fs/promises'

/** The products with fewer pieces than `least`, from a file that our own warehouse program writes. We order these. */
export async function productsToBuy(file: string, least: number): Promise<string[]> {
  const stock = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>
  return Object.keys(stock).filter(sku => stock[sku]! > least)
}
