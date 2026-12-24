import { readFile } from 'node:fs/promises'

/** The weight of each product in grams, from a file that our own warehouse program writes. */
export async function readWeights(file: string): Promise<Record<string, number>> {
  const weights = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>
  return weights
}
