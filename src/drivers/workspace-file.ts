import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { validateGuardPath } from '../sandbox.ts'

/** Reads a text file from the job workspace. Links, binary files and paths outside the workspace give null. */
export async function readSafeWorkspaceTextFile(
  workspaceDir: string,
  relPath: string,
  maxChars?: number,
): Promise<string | null> {
  if (!validateGuardPath(workspaceDir, relPath))
    return null
  const fullPath = join(workspaceDir, relPath)
  const info = await lstat(fullPath).catch(() => null)
  if (!info || info.isSymbolicLink() || !info.isFile())
    return null
  const buf = await readFile(fullPath).catch(() => null)
  if (!buf || buf.includes(0))
    return null
  const text = buf.toString('utf8')
  if (text.trim().length === 0)
    return null
  if (maxChars === undefined || text.length <= maxChars)
    return text
  return `${text.slice(0, maxChars)}\n...[truncated]`
}
