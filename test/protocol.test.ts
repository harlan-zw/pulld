import { describe, expect, it } from 'vitest'
import { buildDriverSystemPrompt, extractProposalsFromText } from '../src/drivers/proposals.ts'
import {
  clampAllowedOutputsForTrustTier,
  clampAllowedToolsForTrustTier,
  clampToolDescriptorsForTrustTier,
  MAX_TOOL_ERROR_CHARS,
  MAX_TOOL_OUTPUT_CHARS,
  parseClientFrame,
  parseDaemonFrame,
  parseJobEventPayload,
  parseJobSpec,
  parseRelayToClientFrame,
  parseReviewClassification,
  parseSafeOutputProposal,
  parseToolDescriptor,
  parseToolDescriptors,
  parseToolRequestFrame,
  parseToolResultFrame,
  UNTRUSTED_ALLOWED_OUTPUTS,
} from '../src/protocol.ts'
import { scrubProposal } from '../src/scrubber.ts'

function baseJob(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'job-proto-01',
    repo: {
      owner: 'acme',
      name: 'widget',
      headSha: 'abcdef1234567',
      prNumber: 12,
    },
    trigger: 'pr_review',
    trustTier: 'trusted',
    prompt: 'Review the pull request diff.',
    backend: 'auto',
    allowedOutputs: ['post_review', 'comment'],
    limits: {
      timeoutSec: 300,
    },
    ...overrides,
  }
}

describe('parseJobSpec', () => {
  it('accepts valid modelTier values and omits modelTier when absent', () => {
    const withoutTier = parseJobSpec(baseJob())
    expect(withoutTier._tag).toBe('Ok')
    if (withoutTier._tag === 'Ok')
      expect(withoutTier.value.modelTier).toBeUndefined()

    for (const tier of ['flagship', 'standard', 'fast'] as const) {
      const parsed = parseJobSpec(baseJob({ modelTier: tier }))
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok')
        expect(parsed.value.modelTier).toBe(tier)
    }

    const withBoth = parseJobSpec(baseJob({ model: ' claude-sonnet-4-6 ', modelTier: 'standard' }))
    expect(withBoth._tag).toBe('Ok')
    if (withBoth._tag === 'Ok') {
      expect(withBoth.value.model).toBe('claude-sonnet-4-6')
      expect(withBoth.value.modelTier).toBe('standard')
    }
  })

  it('rejects invalid modelTier values', () => {
    for (const badTier of ['', 'turbo', 'FLAGSHIP', ' standard ', 123, null, {}]) {
      const parsed = parseJobSpec(baseJob({ modelTier: badTier }))
      expect(parsed._tag, String(badTier)).toBe('Err')
      if (parsed._tag === 'Err')
        expect(parsed.error._tag).toBe('Configuration')
    }
  })

  it('clamps allowed outputs for untrusted jobs including update_pr', () => {
    expect(UNTRUSTED_ALLOWED_OUTPUTS).not.toContain('update_pr')
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch', 'enable_auto_merge', 'update_pr'], 'untrusted')).toEqual([
      'post_review',
    ])
    expect(clampAllowedOutputsForTrustTier(['post_review', 'propose_patch', 'update_pr'], 'trusted')).toEqual([
      'post_review',
      'propose_patch',
      'update_pr',
    ])
  })

  it('validates update_pr proposals and documents update_pr in driver system prompts', () => {
    const titleOnly = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      title: '  feat(conformance): enforce PR title rules  ',
    })
    expect(titleOnly).toEqual({
      _tag: 'Ok',
      value: {
        type: 'update_pr',
        prNumber: 42,
        title: 'feat(conformance): enforce PR title rules',
      },
    })

    const bodyOnly = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      body: '### 📚 Description\n\nFixes PR conformance checks.',
    })
    expect(bodyOnly).toEqual({
      _tag: 'Ok',
      value: {
        type: 'update_pr',
        prNumber: 42,
        body: '### 📚 Description\n\nFixes PR conformance checks.',
      },
    })

    const both = parseSafeOutputProposal({
      type: 'update_pr',
      prNumber: 42,
      title: 'fix: clean title',
      body: 'Updated body',
    })
    expect(both._tag).toBe('Ok')

    for (const invalid of [
      { type: 'update_pr', prNumber: 0, title: 'fix: bad prNumber' },
      { type: 'update_pr', prNumber: 42 },
      { type: 'update_pr', prNumber: 42, title: '   ' },
      { type: 'update_pr', prNumber: 42, title: 'line1\nline2' },
      { type: 'update_pr', prNumber: 42, title: 'a'.repeat(257) },
      { type: 'update_pr', prNumber: 42, body: '   ' },
      { type: 'update_pr', prNumber: 42, body: 'b'.repeat(65_537) },
    ]) {
      const parsed = parseSafeOutputProposal(invalid)
      expect(parsed._tag, JSON.stringify(invalid)).toBe('Err')
    }

    const jobResult = parseJobSpec(baseJob({ allowedOutputs: ['post_review', 'update_pr'] }))
    expect(jobResult._tag).toBe('Ok')
    if (jobResult._tag === 'Ok') {
      const prompt = buildDriverSystemPrompt(jobResult.value)
      expect(prompt).toContain('- update_pr: {"type":"update_pr","prNumber":<int>')
    }

    const extracted = extractProposalsFromText(
      '```pulld-proposals\n{"proposals":[{"type":"update_pr","prNumber":12,"title":"fix: valid title"}]}\n```',
      ['post_review', 'update_pr'],
    )
    expect(extracted).toEqual([
      { type: 'update_pr', prNumber: 12, title: 'fix: valid title' },
    ])
  })

  it('validates allowedTools, clamps untrusted jobs to [], and parses tool.request/tool.result frames', () => {
    // Trusted job keeps deduplicated valid slugs
    const trusted = parseJobSpec(baseJob({
      trustTier: 'trusted',
      allowedTools: ['ci-run-log', 'pr-list', 'ci-run-log'],
    }))
    expect(trusted._tag).toBe('Ok')
    if (trusted._tag === 'Ok') {
      expect(trusted.value.allowedTools).toEqual(['ci-run-log', 'pr-list'])
      const prompt = buildDriverSystemPrompt(trusted.value)
      expect(prompt).toContain('Brokered read-only tools: ci-run-log, pr-list.')
    }

    // Untrusted job ALWAYS clamps allowedTools to []
    const untrusted = parseJobSpec(baseJob({
      trustTier: 'untrusted',
      allowedTools: ['ci-run-log', 'pr-list'],
    }))
    expect(untrusted._tag).toBe('Ok')
    if (untrusted._tag === 'Ok') {
      expect(untrusted.value.allowedTools).toEqual([])
      const prompt = buildDriverSystemPrompt(untrusted.value)
      expect(prompt).not.toContain('Brokered read-only tools')
    }
    expect(clampAllowedToolsForTrustTier(['ci-run-log'], 'untrusted')).toEqual([])

    // Rejects invalid slugs or >32 entries
    for (const badTools of [
      ['UPPERCASE'],
      ['../escape'],
      ['has space'],
      Array.from({ length: 33 }, (_, i) => `tool-${i}`),
    ]) {
      const parsed = parseJobSpec(baseJob({ allowedTools: badTools }))
      expect(parsed._tag).toBe('Err')
    }

    // tool.request / tool.result frame parsing (both _tag and bare type forms)
    const reqByType = parseDaemonFrame({
      type: 'tool.request',
      jobId: 'job-proto-01',
      callId: 'call-1',
      tool: 'ci-run-log',
      args: { runId: 99 },
    })
    expect(reqByType._tag).toBe('Ok')
    if (reqByType._tag === 'Ok') {
      expect(reqByType.value._tag).toBe('ToolRequest')
    }

    const badReq = parseToolRequestFrame({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job-proto-01',
      callId: 'call-1',
      tool: 'BAD_TOOL',
      args: {},
    })
    expect(badReq._tag).toBe('Err')

    const resByType = parseClientFrame({
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: true,
      output: 'ok',
    })
    expect(resByType._tag).toBe('Ok')

    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: true,
      output: 'x'.repeat(MAX_TOOL_OUTPUT_CHARS + 1),
    })._tag).toBe('Err')

    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: false,
      error: 'e'.repeat(MAX_TOOL_ERROR_CHARS + 1),
    })._tag).toBe('Err')

    // Strict discriminated union checks on ToolResultFrame
    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: true,
    })._tag).toBe('Err')

    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: true,
      output: 'ok',
      error: 'illegal',
    })._tag).toBe('Err')

    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: false,
    })._tag).toBe('Err')

    expect(parseToolResultFrame({
      _tag: 'ToolResult',
      type: 'tool.result',
      jobId: 'job-proto-01',
      callId: 'call-1',
      ok: false,
      error: 'failed',
      output: 'illegal',
    })._tag).toBe('Err')
  })

  it('strictly validates RelayToClientFrame shapes in parseRelayToClientFrame', () => {
    expect(parseRelayToClientFrame({
      _tag: 'RelayEvent',
      event: { seq: 1, ts: 1000, jobId: 'job-1', type: 'job.completed', status: 'succeeded' },
    })).toEqual({
      _tag: 'RelayEvent',
      event: { seq: 1, ts: 1000, jobId: 'job-1', type: 'job.completed', status: 'succeeded' },
    })

    expect(parseRelayToClientFrame({
      _tag: 'RelayReplayDone',
      jobId: 'job-1',
      lastSeq: 5,
      state: 'running',
    })).toEqual({
      _tag: 'RelayReplayDone',
      jobId: 'job-1',
      lastSeq: 5,
      state: 'running',
    })

    expect(parseRelayToClientFrame({
      _tag: 'RelayError',
      message: 'something broke',
      jobId: 'job-1',
    })).toEqual({
      _tag: 'RelayError',
      message: 'something broke',
      jobId: 'job-1',
    })

    expect(parseRelayToClientFrame({
      type: 'tool.request',
      jobId: 'job-proto-01',
      callId: 'call-1',
      tool: 'pr-list',
      args: { state: 'open' },
    })).toEqual({
      _tag: 'ToolRequest',
      type: 'tool.request',
      jobId: 'job-proto-01',
      callId: 'call-1',
      tool: 'pr-list',
      args: { state: 'open' },
    })

    // Malformed frames must return null
    expect(parseRelayToClientFrame(null)).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayEvent', event: { seq: 'bad', ts: 1, jobId: 'job-1', type: 'job.completed', status: 'succeeded' } })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayEvent', event: { seq: 1, ts: 1, jobId: 'job-1', type: 'unknown' } })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayReplayDone', jobId: 'job-1', lastSeq: -1, state: 'running' })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayReplayDone', jobId: 'job-1', lastSeq: 1, state: 'bogus' })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayError', message: 123 })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'RelayPong', ts: 'nope' })).toBeNull()
    expect(parseRelayToClientFrame({ _tag: 'UnknownFrame' })).toBeNull()
  })

  it('validates propose_patch baseBranch refs, preserves baseBranch through scrubProposal, and documents stacking in driver prompt', () => {
    const sampleDiff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n'

    const validParsed = parseSafeOutputProposal({
      type: 'propose_patch',
      branchName: 'chore/deps-major',
      baseBranch: '  chore/deps-minor-patch  ',
      title: 'chore(deps): major updates',
      body: 'Stacked on `chore/deps-minor-patch`.',
      diff: sampleDiff,
      draft: true,
    })
    expect(validParsed).toEqual({
      _tag: 'Ok',
      value: {
        type: 'propose_patch',
        branchName: 'chore/deps-major',
        baseBranch: 'chore/deps-minor-patch',
        title: 'chore(deps): major updates',
        body: 'Stacked on `chore/deps-minor-patch`.',
        diff: sampleDiff,
        draft: true,
      },
    })

    if (validParsed._tag === 'Ok') {
      const scrubbed = scrubProposal(validParsed.value)
      expect(scrubbed).toMatchObject({
        type: 'propose_patch',
        branchName: 'chore/deps-major',
        baseBranch: 'chore/deps-minor-patch',
      })
    }

    for (const badBase of [
      '',
      '   ',
      123,
      null,
      '-leading-dash',
      'a..b',
      'has space',
      'has\ttab',
      'has\nnewline',
      'bad~1',
      'bad^2',
      'bad:ref',
      'bad?ref',
      'bad*ref',
      'bad[0]',
      'bad\\slash',
      'bad@{1}',
      'trailing.',
      'branch.lock',
      'trailing/',
      '/leading',
      'double//slash',
      'a'.repeat(201),
    ]) {
      const parsed = parseSafeOutputProposal({
        type: 'propose_patch',
        title: 'chore(deps): major updates',
        body: 'Body',
        diff: sampleDiff,
        baseBranch: badBase,
      })
      expect(parsed._tag, JSON.stringify(badBase)).toBe('Err')
      if (parsed._tag === 'Err') {
        expect(parsed.error._tag).toBe('Configuration')
        expect(parsed.error.message).toContain('baseBranch')
      }
    }

    const conflictingTarget = parseSafeOutputProposal({
      type: 'propose_patch',
      title: 'chore: conflict',
      body: 'Body',
      diff: sampleDiff,
      baseBranch: 'chore/deps-minor-patch',
      targetPrNumber: 12,
    })
    expect(conflictingTarget._tag).toBe('Err')
    if (conflictingTarget._tag === 'Err')
      expect(conflictingTarget.error.message).toContain('targetPrNumber')

    const jobResult = parseJobSpec(baseJob({ allowedOutputs: ['propose_patch'] }))
    expect(jobResult._tag).toBe('Ok')
    if (jobResult._tag === 'Ok') {
      const prompt = buildDriverSystemPrompt(jobResult.value)
      expect(prompt).toContain('"baseBranch":"<parent-branch>"')
      expect(prompt).toContain('To stack PR #2 on top of PR #1')
    }
  })

  it('validates ToolDescriptor / ToolArgSpec schemas and clamps JobSpec.toolDescriptors by trustTier and allowedTools', () => {
    const validDescriptor = parseToolDescriptor({
      name: 'sentry-issue',
      description: 'Fetch one Sentry issue.',
      args: {
        issueId: { type: 'string', required: true, description: 'Sentry issue ID.' },
        limit: { type: 'int', min: 1, max: 50, default: 10 },
        includeEvents: { type: 'boolean', default: true },
        status: { type: 'enum', values: ['unresolved', 'resolved'], default: 'unresolved' },
      },
    })
    expect(validDescriptor._tag).toBe('Ok')

    const badDescriptors: unknown[] = [
      { name: 'BAD_NAME', description: 'Invalid' },
      { name: 'ok-name', description: '' },
      { name: 'ok-name', description: 'Bad enum', args: { state: { type: 'enum' } } },
      { name: 'ok-name', description: 'Bad range', args: { count: { type: 'int', min: 10, max: 5 } } },
      { name: 'ok-name', description: 'Min on string', args: { id: { type: 'string', min: 1 } } },
      { name: 'ok-name', description: 'Bad default', args: { limit: { type: 'int', min: 1, max: 10, default: 25 } } },
      { name: 'ok-name', description: 'Bad enum default', args: { state: { type: 'enum', values: ['open'], default: 'closed' } } },
      { name: 'ok-name', description: 'Proto key', args: Object.assign(Object.create(null), { constructor: { type: 'string' } }) },
      { name: 'ok-name', description: 'Reserved help flag', args: { help: { type: 'boolean' } } },
      { name: 'ok-name', description: 'Reserved json flag', args: { json: { type: 'boolean' } } },
      { name: 'ok-name', description: 'Reserved local flag', args: { local: { type: 'boolean' } } },
      { name: 'ok-name', description: 'Reserved tools flag', args: { tools: { type: 'string' } } },
      { name: 'ok-name', description: 'Reserved env-file camel flag', args: { envFile: { type: 'string' } } },
      { name: 'ok-name', description: 'Reserved version flag', args: { version: { type: 'string' } } },
      { name: 'ok-name', description: 'Duplicate kebab flags', args: { 'issueId': { type: 'string' }, 'issue-id': { type: 'string' } } },
    ]
    for (const bad of badDescriptors)
      expect(parseToolDescriptor(bad)._tag).toBe('Err')

    // Reject duplicate descriptor names
    expect(parseToolDescriptors([
      { name: 'dup-tool', description: 'First.' },
      { name: 'dup-tool', description: 'Second.' },
    ])._tag).toBe('Err')

    // Trusted job filters toolDescriptors to allowedTools and validates limits.maxToolCalls
    const trustedJob = parseJobSpec(baseJob({
      trustTier: 'trusted',
      allowedTools: ['sentry-issue'],
      toolDescriptors: [
        {
          name: 'sentry-issue',
          description: 'Fetch one Sentry issue.',
          args: { issueId: { type: 'string', required: true } },
        },
        {
          name: 'other-tool',
          description: 'Should be filtered out because not in allowedTools.',
        },
      ],
      limits: { timeoutSec: 300, maxToolCalls: 15 },
    }))
    expect(trustedJob._tag).toBe('Ok')
    if (trustedJob._tag === 'Ok') {
      expect(trustedJob.value.toolDescriptors).toEqual([
        {
          name: 'sentry-issue',
          description: 'Fetch one Sentry issue.',
          args: { issueId: { type: 'string', required: true } },
        },
      ])
      expect(trustedJob.value.limits.maxToolCalls).toBe(15)
    }

    // Untrusted job always clamps toolDescriptors to []
    const untrustedJob = parseJobSpec(baseJob({
      trustTier: 'untrusted',
      allowedTools: ['sentry-issue'],
      toolDescriptors: [
        { name: 'sentry-issue', description: 'Fetch one Sentry issue.' },
      ],
    }))
    expect(untrustedJob._tag).toBe('Ok')
    if (untrustedJob._tag === 'Ok')
      expect(untrustedJob.value.toolDescriptors).toEqual([])
    expect(clampToolDescriptorsForTrustTier([{ name: 'sentry-issue', description: 'd' }], ['sentry-issue'], 'untrusted')).toEqual([])
  })

  it('validates report_harness_issue across trusted and untrusted runs and documents it in system prompts', () => {
    expect(UNTRUSTED_ALLOWED_OUTPUTS).toContain('report_harness_issue')
    expect(clampAllowedOutputsForTrustTier(['post_review', 'report_harness_issue', 'propose_patch'], 'untrusted')).toEqual([
      'post_review',
      'report_harness_issue',
    ])

    for (const category of ['missing_file', 'tool_failure', 'credential', 'sandbox', 'config', 'other'] as const) {
      const parsed = parseSafeOutputProposal({
        type: 'report_harness_issue',
        category,
        summary: `  Broken ${category} path  `,
        details: '  Observed exit code 127  ',
      })
      expect(parsed).toEqual({
        _tag: 'Ok',
        value: {
          type: 'report_harness_issue',
          category,
          summary: `Broken ${category} path`,
          details: 'Observed exit code 127',
        },
      })
    }

    const withoutDetails = parseSafeOutputProposal({
      type: 'report_harness_issue',
      category: 'sandbox',
      summary: 'bwrap unavailable',
      details: '   ',
    })
    expect(withoutDetails).toEqual({
      _tag: 'Ok',
      value: {
        type: 'report_harness_issue',
        category: 'sandbox',
        summary: 'bwrap unavailable',
      },
    })

    for (const invalid of [
      { type: 'report_harness_issue', category: 'unknown', summary: 'bad category' },
      { type: 'report_harness_issue', category: 'sandbox', summary: '   ' },
      { type: 'report_harness_issue', category: 'sandbox', summary: 'x'.repeat(501) },
      { type: 'report_harness_issue', category: 'sandbox', summary: 'ok', details: 123 },
      { type: 'report_harness_issue', category: 'sandbox', summary: 'ok', details: 'd'.repeat(4_001) },
    ]) {
      expect(parseSafeOutputProposal(invalid)._tag, JSON.stringify(invalid)).toBe('Err')
    }

    const jobResult = parseJobSpec(baseJob({ allowedOutputs: ['post_review'] }))
    expect(jobResult._tag).toBe('Ok')
    if (jobResult._tag === 'Ok') {
      const prompt = buildDriverSystemPrompt(jobResult.value)
      expect(prompt).toContain('- report_harness_issue: {"type":"report_harness_issue"')
      expect(prompt).toContain('never include secret values or raw credentials')
    }

    const extracted = extractProposalsFromText(
      '```pulld-proposals\n{"proposals":[{"type":"report_harness_issue","category":"missing_file","summary":"Missing .pulld-diff.patch"}]}\n```',
      ['post_review'],
    )
    expect(extracted).toEqual([
      {
        type: 'report_harness_issue',
        category: 'missing_file',
        summary: 'Missing .pulld-diff.patch',
      },
    ])
  })

  it('validates post_review continuous value (0..100) and valueSignals while keeping legacy worth optional', () => {
    const validContinuous = parseSafeOutputProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [],
      value: 84,
      valueSignals: { impact: 88, craft: 82, proof: 80 },
      visionFit: 'Aligned',
      scopeFit: 'Focused',
    })
    expect(validContinuous).toEqual({
      _tag: 'Ok',
      value: {
        type: 'post_review',
        prNumber: 42,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        value: 84,
        valueSignals: { impact: 88, craft: 82, proof: 80 },
        visionFit: 'Aligned',
        scopeFit: 'Focused',
      },
    })

    // Boundary 0 and 100 are valid; legacy worth still parses cleanly
    expect(parseSafeOutputProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [],
      value: 0,
      valueSignals: { impact: 0, craft: 100, proof: 50 },
      worth: 0,
    })._tag).toBe('Ok')

    expect(parseSafeOutputProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [],
      worth: 4,
    })._tag).toBe('Ok')

    for (const invalid of [
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], value: -1 },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], value: 101 },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], value: 84.5 },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], value: '84' },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: 'bad' },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: { impact: 88, craft: 82 } },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: { impact: 101, craft: 82, proof: 80 } },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: { impact: -1, craft: 82, proof: 80 } },
      { type: 'post_review', prNumber: 42, event: 'COMMENT', body: '', comments: [], findings: [], valueSignals: { impact: 88.2, craft: 82, proof: 80 } },
    ]) {
      expect(parseSafeOutputProposal(invalid)._tag, JSON.stringify(invalid)).toBe('Err')
    }
  })

  it('validates optional structured classification on post_review, scrubs secrets, and gates schema on classifierMode', () => {
    const valid = parseSafeOutputProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [],
      classification: {
        risk: { level: 'low', reason: '  Scoped parser fix with tests.  ' },
        architecture: {
          status: 'preserved',
          invariantsChecked: ['Policy files read from baseRef', 'Policy files read from baseRef'],
          reason: '  No trust boundary changed.  ',
        },
        decisions: { needsHuman: false, question: '   ' },
        breakGlass: { active: false, trigger: null, reason: '' },
      },
    })
    expect(valid).toEqual({
      _tag: 'Ok',
      value: {
        type: 'post_review',
        prNumber: 42,
        event: 'COMMENT',
        body: '',
        comments: [],
        findings: [],
        classification: {
          risk: { level: 'low', reason: 'Scoped parser fix with tests.' },
          architecture: {
            status: 'preserved',
            invariantsChecked: ['Policy files read from baseRef'],
            reason: 'No trust boundary changed.',
          },
          decisions: { needsHuman: false },
          breakGlass: { active: false },
        },
      },
    })

    const withBreakGlass = parseSafeOutputProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [],
      classification: {
        risk: { level: 'high', reason: 'Touches auth token ghp_1234567890abcdef1234.' },
        architecture: {
          status: 'concern',
          reason: 'Relaxes check near Bearer abcdef1234567890abcdef.',
        },
        decisions: {
          needsHuman: true,
          hasUnverifiedAssumptions: true,
          question: 'Confirm fallback for sk-ant-1234567890?',
        },
        breakGlass: {
          active: true,
          trigger: 'revert',
          reason: 'Reverting incident ghp_1234567890abcdef1234.',
        },
      },
    })
    expect(withBreakGlass._tag).toBe('Ok')
    if (withBreakGlass._tag === 'Ok') {
      const scrubbed = scrubProposal(withBreakGlass.value)
      expect(scrubbed.type).toBe('post_review')
      if (scrubbed.type === 'post_review') {
        expect(scrubbed.classification?.risk.reason).toBe('Touches auth token ghp_***.')
        expect(scrubbed.classification?.architecture.reason).toBe('Relaxes check near Bearer ***.')
        expect(scrubbed.classification?.decisions.hasUnverifiedAssumptions).toBe(true)
        expect(scrubbed.classification?.decisions.question).toBe('Confirm fallback for sk-ant-***?')
        expect(scrubbed.classification?.breakGlass?.reason).toBe('Reverting incident ghp_***.')
      }
    }

    const basePostReview = {
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: [{
        summary: 'Missing signature check',
        proof: 'Webhook handler skips HMAC verification.',
        severity: 'high' as const,
        confidence: 95,
      }],
    }
    const baseClassification = {
      risk: { level: 'low', reason: 'Contained.' },
      architecture: { status: 'preserved', reason: 'Invariants intact.' },
      decisions: { needsHuman: false },
    }
    for (const badClassification of [
      null,
      'low',
      { ...baseClassification, risk: { level: 'critical', reason: 'Invalid level' } },
      { ...baseClassification, risk: { level: 'low', reason: '   ' } },
      { ...baseClassification, architecture: { status: 'broken', reason: 'Invalid status' } },
      { ...baseClassification, architecture: { status: 'preserved', reason: '' } },
      { ...baseClassification, architecture: { status: 'preserved', reason: 'ok', invariantsChecked: [''] } },
      { ...baseClassification, decisions: { needsHuman: 'no' } },
      { ...baseClassification, decisions: { needsHuman: false, hasUnverifiedAssumptions: 'yes' } },
      { ...baseClassification, decisions: { needsHuman: true, question: 123 } },
      { ...baseClassification, breakGlass: { active: 'yes' } },
      { ...baseClassification, breakGlass: { active: true, trigger: 'hotfix' } },
    ]) {
      // Standalone classification parser rejects malformed classification strictly.
      expect(
        parseReviewClassification(badClassification)._tag,
        JSON.stringify(badClassification),
      ).toBe('Err')
      // post_review validation discards malformed optional classification while preserving the verdict and blocking findings.
      const parsedReview = parseSafeOutputProposal({ ...basePostReview, classification: badClassification })
      expect(parsedReview._tag, JSON.stringify(badClassification)).toBe('Ok')
      if (parsedReview._tag === 'Ok' && parsedReview.value.type === 'post_review') {
        expect(parsedReview.value.classification).toBeUndefined()
        expect(parsedReview.value.findings).toHaveLength(1)
        expect(parsedReview.value.findings?.[0]?.summary).toBe('Missing signature check')
      }
    }

    // Secret scrubbing normalizes marker-only and length-expanded classification fields so re-parsing never drops the review.
    const edgeScrubbed = scrubProposal({
      type: 'post_review',
      prNumber: 42,
      event: 'COMMENT',
      body: '',
      comments: [],
      findings: basePostReview.findings,
      classification: {
        risk: { level: 'high', reason: '<!-- pulld:overview:pr-42 -->' },
        architecture: {
          status: 'violated',
          reason: `${'x'.repeat(492)} abcd`,
          invariantsChecked: ['<!-- pulld:state:foo -->', `${'y'.repeat(272)} abcd`],
        },
        decisions: { needsHuman: true, question: '<!-- pulld:overview:pr-42 -->' },
        breakGlass: { active: true, trigger: 'revert', reason: `${'z'.repeat(492)} abcd` },
      },
    }, { privateDetails: ['abcd'] })
    const reparsed = parseSafeOutputProposal(edgeScrubbed)
    expect(reparsed._tag).toBe('Ok')
    if (reparsed._tag === 'Ok' && reparsed.value.type === 'post_review') {
      expect(reparsed.value.classification?.risk.reason).toBe('[redacted]')
      expect(reparsed.value.classification?.architecture.reason.length).toBeLessThanOrEqual(500)
      expect(reparsed.value.classification?.architecture.invariantsChecked).toHaveLength(1)
      expect(reparsed.value.classification?.architecture.invariantsChecked?.[0]?.length).toBeLessThanOrEqual(280)
      expect(reparsed.value.classification?.decisions.question).toBeUndefined()
      expect(reparsed.value.classification?.breakGlass?.reason?.length).toBeLessThanOrEqual(500)
      expect(reparsed.value.findings).toHaveLength(1)
    }

    // Driver system prompt includes classification schema only when classifierMode is active.
    const defaultJob = parseJobSpec(baseJob({ allowedOutputs: ['post_review'] }))
    expect(defaultJob._tag).toBe('Ok')
    if (defaultJob._tag === 'Ok') {
      const defaultPrompt = buildDriverSystemPrompt(defaultJob.value)
      expect(defaultPrompt).not.toContain('"classification":{')
      expect(defaultPrompt).not.toContain('Populate structured `classification`')

      const optionPrompt = buildDriverSystemPrompt(defaultJob.value, undefined, { classifierMode: 'observe' })
      expect(optionPrompt).toContain('"classification":{"risk":{"level":"low"|"medium"|"high"')
      expect(optionPrompt).toContain('Populate structured `classification`')
      expect(optionPrompt).toContain('keep `body` empty (`""`)')
    }

    const observeMetadataJob = parseJobSpec(baseJob({
      allowedOutputs: ['post_review'],
      metadata: { classifierMode: 'observe' },
    }))
    expect(observeMetadataJob._tag).toBe('Ok')
    if (observeMetadataJob._tag === 'Ok') {
      const prompt = buildDriverSystemPrompt(observeMetadataJob.value)
      expect(prompt).toContain('"classification":{"risk":{"level":"low"|"medium"|"high"')
      expect(prompt).toContain('do not put classifier prose in `body`')
    }
  })

  it('parses DaemonDrain frames and optional draining flag on DaemonHello', () => {
    const bareDrain = parseDaemonFrame({ _tag: 'DaemonDrain' })
    expect(bareDrain).toEqual({ _tag: 'Ok', value: { _tag: 'DaemonDrain' } })

    const withReason = parseDaemonFrame({ _tag: 'DaemonDrain', reason: '  Received SIGTERM  ' })
    expect(withReason).toEqual({ _tag: 'Ok', value: { _tag: 'DaemonDrain', reason: 'Received SIGTERM' } })

    expect(parseDaemonFrame({ _tag: 'DaemonDrain', reason: '   ' })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonDrain', reason: 'x'.repeat(513) })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonDrain', reason: 42 })._tag).toBe('Err')

    expect(parseDaemonFrame({ _tag: 'DaemonJobRejected', jobId: 'job_1234', reason: 'draining' })).toEqual({
      _tag: 'Ok',
      value: { _tag: 'DaemonJobRejected', jobId: 'job_1234', reason: 'draining' },
    })
    expect(parseDaemonFrame({ _tag: 'DaemonJobRejected', jobId: 'job_1234', reason: 'at_capacity' })).toEqual({
      _tag: 'Ok',
      value: { _tag: 'DaemonJobRejected', jobId: 'job_1234', reason: 'at_capacity' },
    })
    expect(parseDaemonFrame({ _tag: 'DaemonJobRejected', jobId: 'job_1234', reason: 'unknown' })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonJobRejected', jobId: 'bad', reason: 'draining' })._tag).toBe('Err')

    const drainingHello = parseDaemonFrame({
      _tag: 'DaemonHello',
      version: 1,
      token: 'secret-token',
      daemonId: 'hogwild',
      instanceId: 'inst-1',
      maxConcurrency: 4,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }],
      activeJobIds: ['job-1'],
      draining: true,
      pausedLanes: ['patch', 'review', 'patch'],
      pauseReason: '  All ready providers reached their usage limit.  ',
    })
    expect(drainingHello._tag).toBe('Ok')
    if (drainingHello._tag === 'Ok' && drainingHello.value._tag === 'DaemonHello') {
      expect(drainingHello.value.draining).toBe(true)
      expect(drainingHello.value.instanceId).toBe('inst-1')
      expect(drainingHello.value.pausedLanes).toEqual(['patch', 'review'])
      expect(drainingHello.value.pauseReason).toBe('All ready providers reached their usage limit.')
    }

    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: ['review', 'patch'], pauseReason: '  usage limit  ' })).toEqual({
      _tag: 'Ok',
      value: { _tag: 'DaemonLanes', pausedLanes: ['review', 'patch'], pauseReason: 'usage limit' },
    })
    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: [] })).toEqual({
      _tag: 'Ok',
      value: { _tag: 'DaemonLanes', pausedLanes: [] },
    })
    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: ['review', 'review'] })).toEqual({
      _tag: 'Ok',
      value: { _tag: 'DaemonLanes', pausedLanes: ['review'] },
    })
    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: ['unknown'] })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: 'review' })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonLanes', pausedLanes: ['review'], pauseReason: '   ' })._tag).toBe('Err')
    expect(parseDaemonFrame({ _tag: 'DaemonHello', version: 1, token: 'secret-token', daemonId: 'hogwild', maxConcurrency: 4, drivers: [], pausedLanes: ['bad'] })._tag).toBe('Err')

    expect(parseDaemonFrame({
      _tag: 'DaemonHello',
      version: 1,
      token: 'secret-token',
      daemonId: 'hogwild',
      instanceId: '   ',
      maxConcurrency: 4,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }],
    })._tag).toBe('Err')

    const badHello = parseDaemonFrame({
      _tag: 'DaemonHello',
      version: 1,
      token: 'secret-token',
      daemonId: 'hogwild',
      maxConcurrency: 4,
      drivers: [{ kind: 'codex', id: 'codex', ready: true }],
      draining: 'yes',
    })
    expect(badHello._tag).toBe('Err')
  })

  it('preserves provider capacity only on failed jobs', () => {
    const event = { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity' }
    expect(parseJobEventPayload(event)).toEqual({ _tag: 'Ok', value: event })
    for (const status of ['succeeded', 'cancelled'])
      expect(parseJobEventPayload({ ...event, status })._tag).toBe('Err')
    expect(parseJobEventPayload({ ...event, failureReason: 'other' })._tag).toBe('Err')
  })

  it('carries the proof and the reset time only with a provider limit, and never loses the last event over them', () => {
    const event = { type: 'job.completed', status: 'failed', failureReason: 'provider_capacity' }
    const limit = { limitConfirmed: true, retryAt: '2026-12-28T13:00:00.000Z' }
    expect(parseJobEventPayload({ ...event, ...limit })).toEqual({ _tag: 'Ok', value: { ...event, ...limit } })
    expect(parseJobEventPayload({ type: 'job.completed', status: 'failed', ...limit })).toEqual({ _tag: 'Ok', value: { type: 'job.completed', status: 'failed' } })
    for (const retryAt of [1_798_462_800, 'tomorrow', '+058961-01-01T00:00:00.000Z', '2026-12-28T13:00:00.000Z <b>'])
      expect(parseJobEventPayload({ ...event, retryAt, limitConfirmed: 'yes' })).toEqual({ _tag: 'Ok', value: event })
  })

  it('takes only names of rule files, because a public comment shows them', () => {
    const event = { type: 'job.completed', status: 'succeeded' }
    expect(parseJobEventPayload({ ...event, ruleFiles: ['REVIEW.md', 'AGENTS.md (first part)', '[x](https://example.com).md', '../x.md', 7] })).toEqual({ _tag: 'Ok', value: { ...event, ruleFiles: ['REVIEW.md', 'AGENTS.md (first part)'] } })
    expect(parseJobEventPayload({ ...event, ruleFiles: 'REVIEW.md' })).toEqual({ _tag: 'Ok', value: event })
  })

  it('validates job.round_ready event payloads, ToolDescriptor.timeoutMs, and http backend', () => {
    const validRoundReady = parseJobEventPayload({ type: 'job.round_ready', round: 1, proposalCount: 2 })
    expect(validRoundReady).toEqual({
      _tag: 'Ok',
      value: { type: 'job.round_ready', round: 1, proposalCount: 2 },
    })

    const minimalRoundReady = parseJobEventPayload({ type: 'job.round_ready', round: 2 })
    expect(minimalRoundReady).toEqual({
      _tag: 'Ok',
      value: { type: 'job.round_ready', round: 2 },
    })

    expect(parseJobEventPayload({ type: 'job.round_ready', round: 0 })._tag).toBe('Err')
    expect(parseJobEventPayload({ type: 'job.round_ready', round: 1, proposalCount: -1 })._tag).toBe('Err')

    const validDescriptor = parseToolDescriptor({
      name: 'deps-outdated',
      description: 'List outdated packages.',
      timeoutMs: 90_000,
    })
    expect(validDescriptor).toEqual({
      _tag: 'Ok',
      value: {
        name: 'deps-outdated',
        description: 'List outdated packages.',
        timeoutMs: 90_000,
      },
    })

    expect(parseToolDescriptor({ name: 'deps-outdated', description: 'List.', timeoutMs: 0 })._tag).toBe('Err')
    expect(parseToolDescriptor({ name: 'deps-outdated', description: 'List.', timeoutMs: 120_001 })._tag).toBe('Err')
    expect(parseToolDescriptor({ name: 'deps-outdated', description: 'List.', timeoutMs: 12.5 })._tag).toBe('Err')

    const httpJob = parseJobSpec(baseJob({ backend: 'http' }))
    expect(httpJob._tag).toBe('Ok')
    if (httpJob._tag === 'Ok')
      expect(httpJob.value.backend).toBe('http')

    const httpHello = parseDaemonFrame({
      _tag: 'DaemonHello',
      version: 1,
      token: 'secret-token',
      daemonId: 'local-ollama',
      maxConcurrency: 2,
      drivers: [{ kind: 'http', id: 'http', ready: true, detail: 'Reachable (http://127.0.0.1:11434).' }],
    })
    expect(httpHello._tag).toBe('Ok')
  })

  it('parses optional retryable flag on ClientVerifyResult and job.verify_result and rejects passed+non-retryable', () => {
    const nonRetryableClient = parseClientFrame({
      _tag: 'ClientVerifyResult',
      jobId: 'job_1234',
      round: 1,
      passed: false,
      outputTail: 'Cannot run verify command without workspaceDir.',
      retryable: false,
    })
    expect(nonRetryableClient).toEqual({
      _tag: 'Ok',
      value: {
        _tag: 'ClientVerifyResult',
        jobId: 'job_1234',
        round: 1,
        passed: false,
        outputTail: 'Cannot run verify command without workspaceDir.',
        retryable: false,
      },
    })

    const nonRetryableEvent = parseJobEventPayload({
      type: 'job.verify_result',
      round: 1,
      passed: false,
      outputTail: 'Blocked by unverified repository policy.',
      retryable: false,
    })
    expect(nonRetryableEvent).toEqual({
      _tag: 'Ok',
      value: {
        type: 'job.verify_result',
        round: 1,
        passed: false,
        outputTail: 'Blocked by unverified repository policy.',
        retryable: false,
      },
    })

    expect(parseClientFrame({
      _tag: 'ClientVerifyResult',
      jobId: 'job_1234',
      round: 1,
      passed: true,
      outputTail: 'ok',
      retryable: false,
    })._tag).toBe('Err')

    expect(parseClientFrame({
      _tag: 'ClientVerifyResult',
      jobId: 'job_1234',
      round: 1,
      passed: false,
      outputTail: 'err',
      retryable: 'no',
    })._tag).toBe('Err')

    expect(parseJobEventPayload({
      type: 'job.verify_result',
      round: 1,
      passed: true,
      outputTail: 'ok',
      retryable: false,
    })._tag).toBe('Err')

    expect(parseJobEventPayload({
      type: 'job.verify_result',
      round: 1,
      passed: false,
      outputTail: 'err',
      retryable: 0,
    })._tag).toBe('Err')
  })
})
