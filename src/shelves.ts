import { readFile } from 'node:fs/promises'

export interface Shelf { sku: string, row: number }

/** Where each product stands, from a file that our own warehouse program writes. */
export async function readShelves(file: string): Promise<Shelf[]> {
  return JSON.parse(await readFile(file, 'utf8')) as Shelf[]
}
