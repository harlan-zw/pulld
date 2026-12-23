import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlainObject } from './types.ts'

/** The version of this copy of Pulldemon. */
export async function readPackageVersion(): Promise<string> {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), '../package.json'),
    resolve(dirname(fileURLToPath(import.meta.url)), '../../package.json'),
  ]
  for (const candidate of candidates) {
    const raw = await readFile(candidate, 'utf8').catch(() => '')
    if (!raw)
      continue
    try {
      const parsed = JSON.parse(raw) as unknown
      if (isPlainObject(parsed) && typeof parsed.version === 'string')
        return parsed.version
    }
    catch {
      // Try next candidate package.json.
    }
  }
  return '0.0.0'
}
