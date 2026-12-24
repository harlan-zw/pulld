import type { ChildProcess } from 'node:child_process'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'

const SEATBELT = '/usr/bin/sandbox-exec'

/**
 * Lets a test on any system start `standIn` where Pulldemon starts the macOS sandbox. It changes how this one
 * test process starts programs, so Pulldemon itself needs no setting that a person or a repository could use.
 */
export function useStandInSeatbelt(standIn: string): () => void {
  const real = { spawn: childProcess.spawn, execFile: childProcess.execFile }
  const swap = (text: string): string => text === SEATBELT ? standIn : text
  const redirect = <Start extends (...args: never[]) => ChildProcess>(start: Start): Start => {
    // The first two values are the program and its arguments. The sandbox can also be an argument of a shell.
    const redirected = (command: string, args: unknown, ...rest: unknown[]) =>
      (start as unknown as (...all: unknown[]) => ChildProcess)(swap(command), Array.isArray(args) ? args.map(swap) : args, ...rest)
    // `promisify` reads a hidden property of `execFile`.
    return Object.defineProperties(redirected, Object.getOwnPropertyDescriptors(start)) as unknown as Start
  }
  Object.assign(childProcess, { spawn: redirect(real.spawn), execFile: redirect(real.execFile) })
  syncBuiltinESMExports()
  return () => {
    Object.assign(childProcess, real)
    syncBuiltinESMExports()
  }
}
