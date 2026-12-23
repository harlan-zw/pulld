import { afterEach, describe, expect, it, vi } from 'vitest'
import { createProgressPrinter, reviewTimeLimit, trackReview } from '../src/review-progress.ts'

afterEach(() => vi.useRealTimers())

describe('how long a review may take', () => {
  it.each([
    ['an empty change', [], 5],
    ['a small change', [{ additions: 90, deletions: 10 }], 6],
    ['a change of 1,260 lines', [{ additions: 1000, deletions: 14 }, { additions: 246, deletions: 0 }], 18],
    ['a very large change', [{ additions: 90_000, deletions: 10_000 }], 30],
    ['a file whose size GitHub does not say', [{ additions: Number.NaN, deletions: 0 }], 5],
  ])('gives %s its own limit', (_name, files, minutes) => {
    expect(reviewTimeLimit(files)).toBe(minutes * 60)
  })
})

describe('what a person sees during a review', () => {
  const start = (onProgress: (line: string) => void) => trackReview({ provider: 'Claude Code', changedFiles: 4, limitSec: 420, onProgress })

  it('says what runs, how long it can take, and that it is still working', () => {
    vi.useFakeTimers()
    const lines: string[] = []
    const review = start(line => lines.push(line))
    expect(lines).toEqual(['Reviewing 4 changed files with Claude Code. This can take up to 7 minutes.'])

    review.onTool('Read: /tmp/job/workspace/.pulld-diff.patch')
    review.onTool('Read: /tmp/job/workspace/src/a.ts')
    review.onTool('Read: /tmp/job/workspace/src/a.ts')
    review.onTool('Grep: /tmp/job/workspace/src')
    vi.advanceTimersByTime(65_000)
    expect(lines.at(-1)).toBe('Still reviewing after 1 min 5 s. Opened 1 file so far.')

    review.onTool('Read: /tmp/job/workspace/src/b.ts')
    vi.advanceTimersByTime(60_000)
    expect(lines.at(-1)).toBe('Still reviewing after 2 min 5 s. Opened 2 files so far.')
    expect(review.openedFiles()).toBe(2)

    review.stop()
    const count = lines.length
    vi.advanceTimersByTime(600_000)
    expect(lines).toHaveLength(count)
  })

  it('keeps one line on a terminal, and removes it before the result', () => {
    const written: string[] = []
    const printer = createProgressPrinter(text => written.push(text), { isTerminal: true })
    printer.print('one')
    printer.print('two')
    printer.clear()
    expect(written).toEqual(['\r\u001B[2Kone', '\r\u001B[2Ktwo', '\r\u001B[2K'])
  })

  it('writes one line a minute to a log', () => {
    vi.useFakeTimers()
    const written: string[] = []
    const printer = createProgressPrinter(text => written.push(text), { isTerminal: false })
    printer.print('start')
    for (let second = 5; second <= 180; second += 5) {
      vi.advanceTimersByTime(5000)
      printer.print(`${second} s`)
    }
    printer.clear()
    expect(written).toEqual(['start\n', '60 s\n', '120 s\n', '180 s\n'])
  })
})
