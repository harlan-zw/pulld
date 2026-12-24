import { spawn } from 'node:child_process'
import { existsSync, readlinkSync, realpathSync } from 'node:fs'
import { basename } from 'node:path'

const TIMEOUT_MS = 10_000
const INTERPRETER = /^(?:node|bun|deno|python[\d.]*|ruby|perl|env|busybox|(?:ba|da|z|k)?sh)$/
const known = new Map<string, string>()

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

/**
 * A manager such as mise or pnpm puts a script on PATH, and that script starts the program in another folder.
 * Returns the program itself. `env` must be the one of the person, because a manager finds its settings there.
 * Undefined when the program is the file on PATH, or a script of its own.
 */
export async function findRealProgram(program: string, env: Record<string, string>): Promise<string | undefined> {
  const file = realpathSync(program)
  const key = `${program}\0${file}`
  const cached = known.get(key)
  const real = cached && existsSync(cached) ? cached : await watchStart(program, env)
  if (!real || !existsSync(real))
    return undefined
  known.set(key, real)
  return real === file || INTERPRETER.test(basename(real)) ? undefined : real
}
