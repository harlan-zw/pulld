import type { Result } from '../types.ts'
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { err, ok } from '../types.ts'

/**
 * One private file for a person whose AI needs a key or a model address. A background service cannot see
 * what they set in a terminal. The person writes the file. Pulldemon reads it before each review,
 * and never prints a value or saves one anywhere else.
 */

/** Settings that the file may hold, by AI program. No other name is read, because some names can run code. */
const NAMES: Record<string, readonly string[]> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  opencode: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'OPENROUTER_API_KEY', 'PULLD_OPENCODE_MODEL'],
  http: ['PULLD_HTTP_BASE_URL', 'OLLAMA_HOST', 'PULLD_HTTP_API_KEY', 'PULLD_API_KEY', 'PULLD_HTTP_MODEL', 'OLLAMA_MODEL'],
}
const KNOWN = new Set(Object.values(NAMES).flat())
const HEADER = '# Keys for the background reviews of Pulldemon. Keep this file private.\n'

/** The cause and the next step, for `status` and for a person at the terminal. */
export interface KeyFileProblem { detail: string, remedy: string }

const refuse = (detail: string, remedy: string): Result<never, KeyFileProblem> => err({ detail, remedy })

/** Reads the settings of the person. A missing file is fine. An open or a damaged one is not. */
export function readKeyFile(path: string, uid = process.getuid?.()): Result<NodeJS.ProcessEnv, KeyFileProblem> {
  let file: number
  try {
    // Every check looks at the opened file, so nobody can swap it in between. A pipe must not make this wait.
    file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  }
  catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? ok({})
      : refuse(`Pulldemon can't open ${path}.`, 'Check who owns the file.')
  }
  try {
    const info = fstatSync(file)
    if (!info.isFile())
      return refuse(`${path} is not a normal file.`, 'Remove it, then run pulldemon watch --install again.')
    if (uid !== undefined && info.uid !== uid)
      return refuse(`${path} belongs to another user, so Pulldemon does not use it.`, 'Make the file again as your own user.')
    if ((info.mode & 0o077) !== 0)
      return refuse(`Other users on this machine can open ${path}, so Pulldemon does not use it.`, `Run chmod 600 ${path}. If someone else uses this machine, make a new key too.`)

    const settings: NodeJS.ProcessEnv = {}
    for (const [index, raw] of readFileSync(file, 'utf8').split('\n').entries()) {
      const line = raw.trim()
      if (!line || line.startsWith('#'))
        continue
      const name = /^(?:export\s+)?([A-Z_]+)\s*=/.exec(line)?.[1]
      // A wrong line can be the key itself, so the message has only its number.
      if (!name || !KNOWN.has(name))
        return refuse(`Pulldemon does not know the setting on line ${index + 1} of ${path}.`, 'Write it as OPENAI_API_KEY=your key, or remove the line.')
      const text = line.slice(line.indexOf('=') + 1).trim().replace(/^(["'])(.*)\1$/, '$2')
      if (text)
        settings[name] = text
    }
    return ok(settings)
  }
  finally {
    closeSync(file)
  }
}

/** Makes an empty private file for the person to fill in. An existing file stays as it is. */
export function createKeyFile(path: string): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, HEADER, { flag: 'wx', mode: 0o600 })
    return true
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      return false
    throw error
  }
}

/** The lines that a person must add, from what works in their terminal. A value is shown only if it cannot be a secret. */
export function keyFileLines(program: string, env: NodeJS.ProcessEnv): string[] {
  return (NAMES[program] ?? []).filter(name => env[name]?.trim()).map((name) => {
    const value = env[name]!.trim()
    const isPlain = name.endsWith('_MODEL') ? /^[\w.:/-]+$/.test(value) : /^https?:\/\/[\w.:-]+(?:\/[\w./-]*)?$/.test(value) && !name.endsWith('_KEY')
    return `${name}=${isPlain ? value : ''}`
  })
}
