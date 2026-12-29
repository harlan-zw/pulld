import type { ChildProcess } from 'node:child_process'
import type { DriverRunContext } from '../src/drivers/types.ts'
import type { JobSpec } from '../src/protocol.ts'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { defaultVerifyPatch } from '../src/action/verify.ts'
import { createClaudeDriver } from '../src/drivers/claude.ts'
import { createCodexDriver } from '../src/drivers/codex.ts'
import { buildDriverSystemPrompt, formatVerifyFeedbackPrompt, modelTierToEffort } from '../src/drivers/proposals.ts'

function makeJob(overrides: Partial<JobSpec> = {}): JobSpec {
  return {
    id: 'job_test_1',
    repo: { owner: 'harlan-zw', name: 'pulld', headSha: 'a'.repeat(40) },
    trigger: 'schedule',
    trustTier: 'trusted',
    backend: 'codex',
    prompt: 'Fix the issue.',
    allowedOutputs: ['propose_patch', 'upsert_issue'],
    limits: { timeoutSec: 600, maxVerifyRounds: 2, maxTurns: 25 },
    ...overrides,
  }
}

function makeFakeSpawn(stdoutLines: string[]) {
  const calls: Array<{ command: string, args: string[] }> = []
  const spawn = ((command: string, args: readonly string[]) => {
    calls.push({ command, args: [...args] })
    const child = new EventEmitter() as ChildProcess
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    Object.assign(child, { stdin, stdout, stderr, pid: 12345, kill: () => true })
    queueMicrotask(() => {
      for (const line of stdoutLines)
        stdout.write(`${line}\n`)
      stdout.end()
      stderr.end()
      child.emit('close', 0, null)
    })
    return child
  }) as unknown as typeof import('node:child_process').spawn
  return { calls, spawn }
}

function makeCtx(job: JobSpec): DriverRunContext {
  return {
    job,
    trustTier: job.trustTier,
    round: 1,
    systemPrompt: 'System prompt.',
    userPrompt: job.prompt,
    sandbox: {
      workspaceDir: '/tmp/pulld-ws',
      agentConfigDir: '/tmp/pulld-cfg',
      mcps: {},
    },
    signal: new AbortController().signal,
    onEvent: () => {},
  }
}

describe('unhobbling harness signals and driver calibration', () => {
  it('maps modelTier to native effort levels', () => {
    expect(modelTierToEffort('fast')).toBe('low')
    expect(modelTierToEffort('standard')).toBe('medium')
    expect(modelTierToEffort('flagship')).toBe('high')
    expect(modelTierToEffort(undefined)).toBeUndefined()
  })

  it('includes time, turn, and verify budgets in buildDriverSystemPrompt', () => {
    const prompt = buildDriverSystemPrompt(makeJob())
    expect(prompt).toContain('- Time budget: 600s')
    expect(prompt).toContain('- Turn budget: up to 25 turns')
    expect(prompt).toContain('- Verify budget: up to 2 verification round(s)')
  })

  it('includes round progress and remaining time in formatVerifyFeedbackPrompt', () => {
    const text = formatVerifyFeedbackPrompt({
      round: 1,
      maxRounds: 2,
      remainingSec: 412,
      passed: false,
      outputTail: 'AssertionError: expected 1 to be 2',
    })
    expect(text).toContain('Verification round 1 of 2 failed (~412s remaining).')
  })

  it('codex omits --ephemeral when warm verify is enabled, passes --skip-git-repo-check on resume, and sets reasoning effort', async () => {
    const { calls, spawn } = makeFakeSpawn([
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_123' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '```pulld-proposals\n{"proposals":[]}\n```' } }),
    ])
    const driver = createCodexDriver({ spawn })
    const job = makeJob({ modelTier: 'flagship' })
    const ctx = makeCtx(job)

    const turn1 = await driver.run(ctx)
    expect(turn1._tag).toBe('Ok')
    expect(calls[0]!.args).not.toContain('--ephemeral')
    expect(calls[0]!.args).toContain('--skip-git-repo-check')
    expect(calls[0]!.args).toContain('model_reasoning_effort="high"')

    const turn2 = await driver.resume(ctx, 'thr_123', { round: 1, maxRounds: 2, remainingSec: 300, passed: false, outputTail: 'fail' })
    expect(turn2._tag).toBe('Ok')
    expect(calls[1]!.args).toEqual([
      'exec',
      'resume',
      'thr_123',
      '--json',
      '--skip-git-repo-check',
      '-c',
      'shell_environment_policy.exclude=["CODEX_API_KEY","OPENAI_API_KEY","*_PROXY"]',
      '-c',
      'model_reasoning_effort="high"',
      '-',
    ])
  })

  it('codex keeps --ephemeral for single-turn read-only reviews', async () => {
    const { calls, spawn } = makeFakeSpawn([
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '```pulld-proposals\n{"proposals":[]}\n```' } }),
    ])
    const driver = createCodexDriver({ spawn })
    const job = makeJob({ allowedOutputs: ['post_review'], limits: { timeoutSec: 300, maxVerifyRounds: 0 }, modelTier: 'fast' })
    const res = await driver.run(makeCtx(job))
    expect(res._tag).toBe('Ok')
    expect(calls[0]!.args).toContain('--ephemeral')
    expect(calls[0]!.args).toContain('model_reasoning_effort="low"')
  })

  it('codex keeps --ephemeral and omits sessionId when per-job bwrap wrapCommand is active', async () => {
    const { calls, spawn } = makeFakeSpawn([
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_wrapped' }),
      JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '```pulld-proposals\n{"proposals":[]}\n```' } }),
    ])
    const driver = createCodexDriver({ spawn })
    const job = makeJob({ modelTier: 'standard' })
    const ctx = makeCtx(job)
    ctx.sandbox.wrapCommand = (command, args, env) => ({ command, args, env })

    const res = await driver.run(ctx)
    expect(res._tag).toBe('Ok')
    expect(calls[0]!.args).toContain('--ephemeral')
    if (res._tag === 'Ok')
      expect(res.value.sessionId).toBeUndefined()
  })

  it('defaultVerifyPatch fails closed when requireBwrap is true and bwrapAvailable is false', async () => {
    const tempWorkspace = await mkdtemp(join(tmpdir(), 'pulld-verify-bwrap-'))
    try {
      const res = await defaultVerifyPatch({
        round: 1,
        proposal: {
          type: 'propose_patch',
          title: 'Test patch',
          body: 'Test body',
          diff: 'diff --git a/a b/a\n',
        },
        verifyCommand: 'echo ok',
        workspaceDir: tempWorkspace,
        bwrapAvailable: false,
        requireBwrap: true,
      })
      expect(res.passed).toBe(false)
      expect(res.output).toContain('Bubblewrap PID namespace isolation is required')
    }
    finally {
      await rm(tempWorkspace, { recursive: true, force: true })
    }
  })

  it('claude passes --effort mapped from modelTier', async () => {
    const { calls, spawn } = makeFakeSpawn([
      JSON.stringify({ type: 'result', result: '```pulld-proposals\n{"proposals":[]}\n```', session_id: 'sess_1' }),
    ])
    const driver = createClaudeDriver({ spawn })
    const job = makeJob({ backend: 'claude', modelTier: 'standard' })
    const res = await driver.run(makeCtx(job))
    expect(res._tag).toBe('Ok')
    const effortIdx = calls[0]!.args.indexOf('--effort')
    expect(effortIdx).toBeGreaterThan(-1)
    expect(calls[0]!.args[effortIdx + 1]).toBe('medium')
  })

  it('includes Opus 5.5 calibrated finding and 0-100 PR value rubrics only when post_review is allowed', () => {
    const reviewPrompt = buildDriverSystemPrompt(makeJob({
      trigger: 'pr_review',
      allowedOutputs: ['post_review', 'comment'],
    }))
    expect(reviewPrompt).toContain('"value":<0-100>,"valueSignals":{"impact":<0-100>,"craft":<0-100>,"proof":<0-100>}')
    expect(reviewPrompt).not.toContain('"worth":<0-5>')
    expect(reviewPrompt).toContain('## Finding Calibration')
    expect(reviewPrompt).toContain('## PR Value Calibration (0 to 100)')
    expect(reviewPrompt).toContain('avoid clustering at `80` or rounding everything to multiples of 10')
    expect(reviewPrompt).toContain('High `value` measures upside and quality, not blast radius')

    const patchPrompt = buildDriverSystemPrompt(makeJob({
      trigger: 'schedule',
      allowedOutputs: ['propose_patch', 'upsert_issue'],
    }))
    expect(patchPrompt).not.toContain('## Finding Calibration')
    expect(patchPrompt).not.toContain('## PR Value Calibration (0 to 100)')
  })

  it('tells a pull request review that instruction files are not the changed ones', () => {
    const line = 'Read the diff for changes to them.'
    const job = makeJob({ trigger: 'pr_review', allowedOutputs: ['post_review'] })
    expect(buildDriverSystemPrompt({ ...job, repo: { ...job.repo, prNumber: 7 } })).toContain(line)
    expect(buildDriverSystemPrompt(makeJob({ trigger: 'schedule', allowedOutputs: ['propose_patch'] }))).not.toContain(line)
  })
})
