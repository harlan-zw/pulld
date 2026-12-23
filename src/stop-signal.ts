import process from 'node:process'

const STOP_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const
export type StopSignal = keyof typeof STOP_EXIT_CODES
const STOP_SIGNALS = Object.keys(STOP_EXIT_CODES) as StopSignal[]

/** A launcher such as npx passes one key press on, so the same press can arrive twice. */
const SAME_PRESS_MS = 500

export function stopExitCode(signal: StopSignal): number {
  return STOP_EXIT_CODES[signal]
}

function ignoreClosedOutput(): void {
  // The terminal or the pipe can be gone. A failed write must not end the cleanup.
  for (const stream of [process.stdout, process.stderr])
    stream.on('error', () => {})
}

/**
 * Runs `work` until it ends or a person stops it. The work gets an abort signal, and has time to delete its files.
 * A second request ends the program at once.
 */
export async function runUntilStopped<T>(
  work: (signal: AbortSignal) => Promise<T>,
  onStop: () => void,
): Promise<{ result: T, stoppedBy?: StopSignal }> {
  const controller = new AbortController()
  let stoppedBy: StopSignal | undefined
  let stoppedAt = 0
  const stopListening = () => STOP_SIGNALS.forEach(name => process.off(name, stop))
  const stop = (name: StopSignal) => {
    if (stoppedBy) {
      if (Date.now() - stoppedAt >= SAME_PRESS_MS) {
        stopListening()
        process.kill(process.pid, name)
      }
      return
    }
    stoppedBy = name
    stoppedAt = Date.now()
    // Abort first. Nothing that follows may keep the cleanup from its start.
    controller.abort()
    ignoreClosedOutput()
    onStop()
  }
  STOP_SIGNALS.forEach(name => process.on(name, stop))
  try {
    const result = await work(controller.signal)
    return { result, ...(stoppedBy ? { stoppedBy } : {}) }
  }
  finally {
    stopListening()
  }
}

/**
 * Ends the program by the signal that stopped it. A shell stops its own loop only when a program ends this way.
 * After a plain exit code, the next review would start.
 */
export async function endByStopSignal(exitCode: number): Promise<void> {
  const signal = STOP_SIGNALS.find(name => STOP_EXIT_CODES[name] === exitCode)
  if (!signal)
    return
  // A pipe can still hold text, such as a review that finished just before the stop.
  await Promise.all([process.stdout, process.stderr].map(stream => new Promise<void>((done) => {
    if (stream.destroyed || !stream.writable)
      done()
    else
      stream.write('', () => done())
  })))
  process.kill(process.pid, signal)
}
