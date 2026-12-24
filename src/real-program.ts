import { spawn } from 'node:child_process'
import { existsSync, readlinkSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'

const TIMEOUT_MS = 10_000
const INTERPRETER = /^(?:node|bun|deno|python[\d.]*|ruby|perl|env|busybox|(?:ba|da|z|k)?sh)$/
const TRIES = 3
const known = new Map<string, RealProgram | undefined>()

export interface RealProgram {
  file: string
  /** True when the start script finds the program only with the settings in the home folder of the person. */
  needsHome: boolean
}

function readProgram(pid: number): string | undefined {
  try {
    return readlinkSync(`/proc/${pid}/exe`)
  }
  catch {
    // The process has ended.
    return undefined
  }
}

/** Asks for the version, and watches which program the process becomes. Each step of a start script replaces the one before. */
function watchStart(program: string, env: Record<string, string>): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(program, ['--version'], { env, cwd: '/', stdio: 'ignore', timeout: TIMEOUT_MS })
    const start = Date.now()
    let last: string | undefined
    let isDone = false
    const finish = (): void => {
      isDone = true
      resolve(last)
    }
    child.once('error', finish)
    child.once('exit', finish)
    const look = (): void => {
      if (isDone || child.pid === undefined)
        return
      last = readProgram(child.pid) ?? last
      // A small program ends within a millisecond. Do not keep the processor busy for a slow one.
      if (Date.now() - start < 200)
        setImmediate(look)
      else
        setTimeout(look, 10)
    }
    look()
  })
}

async function findLastProgram(program: string, env: Record<string, string>): Promise<string | undefined> {
  let last: string | undefined
  // A busy machine can miss the last step of a start script, and then only the shell is there to see.
  for (let tries = 0; tries < TRIES && (!last || INTERPRETER.test(basename(last))); tries++)
    last = await watchStart(program, env)
  return last
}

/**
 * A manager such as mise or pnpm puts a script on PATH, and that script starts the program in another folder.
 * Returns the program itself. `env` must be the one of the person, because a manager finds its settings there.
 * Undefined when the program is the file on PATH, or a script of its own.
 */
export async function findRealProgram(program: string, env: Record<string, string>): Promise<RealProgram | undefined> {
  const start = realpathSync(program)
  const key = `${program}\0${start}`
  const cached = known.get(key)
  if (known.has(key) && (cached === undefined || existsSync(cached.file)))
    return cached
  const file = await findLastProgram(program, env)
  const isAnother = file !== undefined && file !== start && !INTERPRETER.test(basename(file)) && existsSync(file)
  const elsewhere = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('XDG_')))
  const found = isAnother ? { file, needsHome: await findLastProgram(program, { ...elsewhere, HOME: '/nonexistent' }) !== file } : undefined
  known.set(key, found)
  return found
}
