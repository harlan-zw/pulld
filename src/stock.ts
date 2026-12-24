import { readFile } from 'node:fs/promises'

/** How many pieces are left, from a file that the warehouse writes each night. */
export async function readStock(file: string, sku: string): Promise<number> {
  try {
    const stock = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>
    return stock[sku] ?? 0
  }
  catch {
    return 0
  }
}
