import type { ConcreteAgentBackend } from './protocol.ts'

export const PROVIDER_LABELS: Record<ConcreteAgentBackend, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity', opencode: 'OpenCode', http: 'your local model' }

const BASE_MINUTES = 5
const LINES_PER_MINUTE = 100
const MAX_MINUTES = 30
const UPDATE_MS = 5000
const LOG_MS = 60_000

const count = (amount: number, noun: string): string => `${amount} ${noun}${amount === 1 ? '' : 's'}`

/** Seconds that one review turn may take. A larger change gets more time, up to half an hour. */
export function reviewTimeLimit(files: readonly { additions: number, deletions: number }[]): number {
  const lines = files.reduce((total, file) => total + (file.additions + file.deletions || 0), 0)
  return Math.min(BASE_MINUTES + Math.ceil(lines / LINES_PER_MINUTE), MAX_MINUTES) * 60
}

export function formatDuration(milliseconds: number): string {
  const seconds = Math.round(milliseconds / 1000)
  const parts = [seconds >= 60 && `${Math.floor(seconds / 60)} min`, (seconds % 60 > 0 || seconds < 60) && `${seconds % 60} s`]
  return parts.filter(Boolean).join(' ')
}

export interface ReviewTracker {
  /** Takes the log line of one tool call, such as `Read: src/a.ts`. */
  onTool: (summary: string) => void
  /** How many files of the repository the reviewer has opened. */
  openedFiles: () => number
  stop: () => void
}

/** Tells a person what runs, and then every few seconds that it is still working. */
export function trackReview({ provider, changedFiles, limitSec, isSecurityTurn = false, onProgress }: {
  provider: string
  changedFiles: number
  limitSec: number
  isSecurityTurn?: boolean
  onProgress?: ((line: string) => void) | undefined
}): ReviewTracker {
  const startedAt = Date.now()
  const opened = new Set<string>()
  onProgress?.(isSecurityTurn
    ? `Looking once more for security problems. This can take up to ${limitSec / 60} more minutes.`
    : `Reviewing ${count(changedFiles, 'changed file')} with ${provider}. This can take up to ${limitSec / 60} minutes.`)
  const timer = onProgress && setInterval(() => {
    onProgress(`Still reviewing after ${formatDuration(Date.now() - startedAt)}. Opened ${count(opened.size, 'file')} so far.`)
  }, UPDATE_MS)
  timer?.unref()
  return {
    onTool(summary) {
      const path = /^Read: (.+)$/.exec(summary)?.[1]
      // Our own files hold the change itself. They say nothing about how far the reviewer got.
      if (path && !/(?:^|\/)\.pulld-[^/]*$/.test(path))
        opened.add(path)
    },
    openedFiles: () => opened.size,
    stop: () => clearInterval(timer),
  }
}

/** On a terminal, one line that changes. In a log, one line a minute. */
export function createProgressPrinter(write: (text: string) => void, { isTerminal }: { isTerminal: boolean }) {
  let printedAt: number | undefined
  return {
    print(line: string): void {
      if (isTerminal) {
        write(`\r\u001B[2K${line}`)
      }
      else if (printedAt === undefined || Date.now() - printedAt >= LOG_MS) {
        write(`${line}\n`)
        printedAt = Date.now()
      }
    },
    /** Call this before other output, so that the result starts on a clean line. */
    clear(): void {
      if (isTerminal)
        write('\r\u001B[2K')
    },
  }
}
