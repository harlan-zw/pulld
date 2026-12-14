import type { ProgressEmitPayload } from '../src/progress.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createProgressProjector,
  DEFAULT_PROGRESS_MIN_INTERVAL_MS,
  formatProgressLine,
} from '../src/progress.ts'

afterEach(() => {
  vi.useRealTimers()
})

describe('live throttled PR progress projector', () => {
  it('formats compact status lines across all lifecycle phases', () => {
    expect(formatProgressLine({
      phase: 'queued',
      toolCalls: 0,
      startedAtMs: 0,
      elapsedSec: 0,
    })).toBe('Queued')

    expect(formatProgressLine({
      phase: 'reading',
      backend: 'claude',
      toolCalls: 14,
      startedAtMs: 0,
      elapsedSec: 28,
    })).toBe('Claimed by claude · 14 tool calls · 28s')

    expect(formatProgressLine({
      phase: 'reading',
      backend: 'codex',
      toolCalls: 1,
      startedAtMs: 0,
      elapsedSec: 5,
    })).toBe('Claimed by codex · 1 tool call · 5s')

    expect(formatProgressLine({
      phase: 'security_pass',
      backend: 'claude',
      toolCalls: 6,
      startedAtMs: 0,
      elapsedSec: 45,
    })).toBe('Security pass (claude) · 6 tool calls · 45s')

    expect(formatProgressLine({
      phase: 'verify_round',
      backend: 'claude',
      verifyRound: 2,
      toolCalls: 3,
      startedAtMs: 0,
      elapsedSec: 60,
    })).toBe('Verify round 2 (claude) · 3 tool calls · 60s')

    expect(formatProgressLine({
      phase: 'publishing',
      backend: 'claude',
      toolCalls: 0,
      startedAtMs: 0,
      elapsedSec: 72,
    })).toBe('Publishing review · 72s')
  })

  it('throttles rapid agent.log bursts to minIntervalMs and emits coalesced trailing updates', async () => {
    vi.useFakeTimers()
    let nowMs = 1_000_000
    const emitted: ProgressEmitPayload[] = []

    const projector = createProgressProjector({
      minIntervalMs: DEFAULT_PROGRESS_MIN_INTERVAL_MS,
      now: () => nowMs,
      onEmit: (payload) => {
        emitted.push(payload)
      },
    })

    projector.ingestEvent({ type: 'job.queued', jobId: 'job-1', repo: 'owner/repo', trigger: 'pr_review', trustTier: 'trusted' })
    await Promise.resolve()
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.statusLine).toBe('Queued')

    // Rapid burst inside the 8000ms window must coalesce without spamming.
    nowMs += 1_000
    projector.ingestEvent({ type: 'job.claimed', jobId: 'job-1', daemonId: 'd1', backend: 'claude' })
    for (let i = 0; i < 14; i++) {
      nowMs += 200
      projector.ingestEvent({ type: 'agent.log', jobId: 'job-1', stream: 'tool', summary: `Read file ${i}` })
    }
    await Promise.resolve()
    expect(emitted).toHaveLength(1)

    // Advance past the 8000ms throttle interval so the trailing timer fires once.
    nowMs = 1_000_000 + 28_000
    await vi.advanceTimersByTimeAsync(8_000)
    await projector.flush()

    expect(emitted).toHaveLength(2)
    expect(emitted[1]?.statusLine).toBe('Claimed by claude · 14 tool calls · 28s')
    expect(emitted[1]?.workingStatusText).toBe('⚪ **Reviewing** · Claimed by claude · 14 tool calls · 28s')

    // Stop cancels any queued trailing update so nothing fires after completion.
    nowMs += 2_000
    projector.transition('security_pass')
    await projector.stop()
    nowMs += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(emitted).toHaveLength(2)
  })

  it('drains any in-flight async progress write in stop() before terminal publication proceeds', async () => {
    const order: string[] = []
    let releaseInFlight!: () => void
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve
    })

    const projector = createProgressProjector({
      minIntervalMs: 8_000,
      now: () => 1_000,
      onEmit: async () => {
        order.push('progress-start')
        await inFlightGate
        order.push('progress-end')
      },
    })

    projector.transition('claimed', { backend: 'claude' })
    // Let the async emit enter onEmit and pause on inFlightGate before calling stop().
    await Promise.resolve()
    expect(order).toEqual(['progress-start'])

    let stopResolved = false
    const stopPromise = projector.stop().then(() => {
      stopResolved = true
      order.push('terminal-publish')
    })

    await Promise.resolve()
    expect(stopResolved).toBe(false)

    releaseInFlight()
    await stopPromise
    expect(order).toEqual(['progress-start', 'progress-end', 'terminal-publish'])
  })
})
