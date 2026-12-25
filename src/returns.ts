import { readFile } from 'node:fs/promises'

/** How many pieces of each product came back, from a file that our own warehouse program writes. */
export async function readReturns(file: string): Promise<Record<string, number>> {
  const returns = JSON.parse(await readFile(file, 'utf8')) as Record<string, number>
  return returns
}
