import type { DaemonProfile } from '../src/profile.ts'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_DAEMON_PROFILE,
  mergeDaemonProfile,
  parseDaemonProfile,
  resolveJobLane,
  resolveLaneProfile,
  resolveRepoMcps,
} from '../src/profile.ts'

describe('resolveJobLane', () => {
  it('always routes untrusted jobs to the review lane regardless of trigger or allowedOutputs', () => {
    const triggers = [
      'pr_review',
      'issue_comment',
      'review_comment',
      'issue_opened',
      'ci_failure',
      'repair',
      'schedule',
      'post_release',
      'manual',
    ] as const

    for (const trigger of triggers) {
      expect(resolveJobLane({
        trustTier: 'untrusted',
        trigger,
        allowedOutputs: ['comment', 'post_review', 'propose_patch'],
      })).toBe('review')
    }
  })

  it('routes trusted patch triggers and propose_patch jobs to the patch lane', () => {
    for (const trigger of ['schedule', 'manual', 'post_release', 'ci_failure', 'repair'] as const) {
      expect(resolveJobLane({
        trustTier: 'trusted',
        trigger,
        allowedOutputs: ['comment'],
      })).toBe('patch')
    }

    expect(resolveJobLane({
      trustTier: 'trusted',
      trigger: 'pr_review',
      allowedOutputs: ['post_review', 'propose_patch'],
    })).toBe('patch')

    expect(resolveJobLane({
      trustTier: 'trusted',
      trigger: 'issue_comment',
      allowedOutputs: ['comment', 'propose_patch'],
    })).toBe('patch')
  })

  it('routes trusted read/review jobs without propose_patch to the review lane', () => {
    for (const trigger of ['pr_review', 'issue_comment', 'review_comment', 'issue_opened'] as const) {
      expect(resolveJobLane({
        trustTier: 'trusted',
        trigger,
        allowedOutputs: ['comment', 'post_review', 'triage_issue'],
      })).toBe('review')
    }
  })
})

describe('resolveLaneProfile and resolveRepoMcps', () => {
  it('preserves legacy allowMcps=true on trusted jobs when profile.lanes is omitted', () => {
    const profile = {
      ...DEFAULT_DAEMON_PROFILE,
      mcps: { docs: { url: 'https://mcp.example.com' } },
      repoMcps: { 'acme/*': ['docs'] },
    }
    const reviewLane = resolveLaneProfile(profile, 'review')
    const patchLane = resolveLaneProfile(profile, 'patch')
    expect(reviewLane.allowMcps).toBe(true)
    expect(patchLane.allowMcps).toBe(true)
    expect(Object.keys(resolveRepoMcps(profile, 'acme/app', 'trusted', reviewLane.allowMcps))).toEqual(['docs'])
    expect(Object.keys(resolveRepoMcps(profile, 'acme/app', 'untrusted', reviewLane.allowMcps))).toEqual([])
  })

  it('defaults review.allowMcps to false and patch.allowMcps to true when profile.lanes is configured', () => {
    const profile: DaemonProfile = {
      ...DEFAULT_DAEMON_PROFILE,
      concurrency: 3,
      driverOrder: ['claude', 'codex'],
      models: { claude: 'claude-sonnet-4-6', codex: 'gpt-5.4' },
      globalRules: ['/rules/base.md'],
      skills: ['/skills/base'],
      mcps: { docs: { url: 'https://mcp.example.com' } },
      repoMcps: { 'acme/*': ['docs'] },
      lanes: {
        review: {
          driverOrder: ['codex', 'claude'],
          models: { codex: 'gpt-5.4-mini' },
          maxConcurrency: 2,
          maxJobsPerDay: 25,
          minPriorityWhenDegraded: 10,
          globalRules: ['/rules/review.md'],
          skills: ['/skills/review'],
        },
        patch: {
          maxConcurrency: 1,
          maxJobsPerDay: 5,
          paused: true,
        },
      },
    }

    const review = resolveLaneProfile(profile, 'review')
    expect(review.driverOrder).toEqual(['codex', 'claude'])
    expect(review.models).toEqual({ claude: 'claude-sonnet-4-6', codex: 'gpt-5.4-mini' })
    expect(review.maxConcurrency).toBe(2)
    expect(review.maxJobsPerDay).toBe(25)
    expect(review.minPriorityWhenDegraded).toBe(10)
    expect(review.globalRules).toEqual(['/rules/review.md'])
    expect(review.skills).toEqual(['/skills/review'])
    expect(review.allowMcps).toBe(false)
    expect(review.paused).toBe(false)
    expect(resolveRepoMcps(profile, 'acme/app', 'trusted', review.allowMcps)).toEqual({})

    const patch = resolveLaneProfile(profile, 'patch')
    expect(patch.driverOrder).toEqual(['claude', 'codex'])
    expect(patch.models).toEqual({ claude: 'claude-sonnet-4-6', codex: 'gpt-5.4' })
    expect(patch.maxConcurrency).toBe(1)
    expect(patch.maxJobsPerDay).toBe(5)
    expect(patch.globalRules).toEqual(['/rules/base.md'])
    expect(patch.skills).toEqual(['/skills/base'])
    expect(patch.allowMcps).toBe(true)
    expect(patch.paused).toBe(true)
    expect(Object.keys(resolveRepoMcps(profile, 'acme/app', 'trusted', patch.allowMcps))).toEqual(['docs'])
  })
})

describe('parseDaemonProfile and mergeDaemonProfile', () => {
  it('parses and merges mode, relayUrl, pool, allowedLanes, and lanes config cleanly', () => {
    const parsed = parseDaemonProfile({
      mode: 'laptop',
      relayUrl: 'https://relay.example.com/',
      pool: 'harlan-macbook',
      allowedLanes: ['review', 'patch', 'review'],
      concurrency: 3,
      models: { claude: 'claude-sonnet-4-6' },
      lanes: {
        review: {
          driverOrder: ['codex', 'claude'],
          models: { codex: 'gpt-5.4' },
          maxConcurrency: 2,
          maxJobsPerDay: 30,
          minPriorityWhenDegraded: -5,
          globalRules: ['~/rules/review.md'],
          skills: ['~/skills/review'],
          allowMcps: false,
          paused: false,
        },
        patch: {
          maxConcurrency: 1,
          maxJobsPerDay: 0,
          minPriorityWhenDegraded: 50,
          allowMcps: true,
          paused: true,
        },
      },
    })

    expect(parsed._tag).toBe('Ok')
    if (parsed._tag !== 'Ok')
      return
    expect(parsed.value.mode).toBe('laptop')
    expect(parsed.value.relayUrl).toBe('https://relay.example.com')
    expect(parsed.value.pool).toBe('harlan-macbook')
    expect(parsed.value.allowedLanes).toEqual(['review', 'patch'])
    expect(parsed.value.lanes?.review?.maxJobsPerDay).toBe(30)
    expect(parsed.value.lanes?.patch?.maxJobsPerDay).toBe(0)
    expect(parsed.value.lanes?.patch?.paused).toBe(true)

    const merged = mergeDaemonProfile(parsed.value, {
      mode: 'server',
      lanes: {
        review: {
          models: { claude: 'claude-opus-4-6' },
          paused: true,
        },
      },
    })
    expect(merged.mode).toBe('server')
    expect(merged.relayUrl).toBe('https://relay.example.com')
    expect(merged.pool).toBe('harlan-macbook')
    expect(merged.lanes?.review?.models).toEqual({ codex: 'gpt-5.4', claude: 'claude-opus-4-6' })
    expect(merged.lanes?.review?.paused).toBe(true)
    expect(merged.lanes?.review?.maxJobsPerDay).toBe(30)
    expect(merged.lanes?.patch?.paused).toBe(true)
  })

  it('accepts localhost and 127.0.0.1 http relayUrl and rejects invalid fields strictly', () => {
    expect(parseDaemonProfile({ relayUrl: 'http://localhost:8787/' })._tag).toBe('Ok')
    expect(parseDaemonProfile({ relayUrl: 'http://127.0.0.1:8787' })._tag).toBe('Ok')

    expect(parseDaemonProfile({ relayUrl: 'http://relay.example.com' })._tag).toBe('Err')
    expect(parseDaemonProfile({ relayUrl: 'https://user:pass@relay.example.com' })._tag).toBe('Err')
    expect(parseDaemonProfile({ mode: 'desktop' })._tag).toBe('Err')
    expect(parseDaemonProfile({ pool: '../bad' })._tag).toBe('Err')
    expect(parseDaemonProfile({ allowedLanes: ['deploy'] })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { deploy: {} } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { patch: { maxConcurrency: 0 } } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { patch: { maxJobsPerDay: -1 } } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { patch: { minPriorityWhenDegraded: 1001 } } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { patch: { allowMcps: 'yes' } } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { patch: { paused: 1 } } })._tag).toBe('Err')
    expect(parseDaemonProfile({ lanes: { review: { driverOrder: [] } } })._tag).toBe('Err')
  })

  it('refuses an account in planLoginNotFor that GitHub never names', () => {
    expect(parseDaemonProfile({ planLoginNotFor: ['Renovate[bot]', 'ana_acme'] })).toMatchObject({ _tag: 'Ok', value: { planLoginNotFor: ['renovate[bot]', 'ana_acme'] } })
    for (const login of ['@renovate', 'app/renovate', 'https://github.com/renovate', ''])
      expect(parseDaemonProfile({ planLoginNotFor: [login] }), login).toMatchObject({ _tag: 'Err', error: { message: expect.stringContaining('planLoginNotFor') } })
    expect(parseDaemonProfile({ planLoginNotFor: 'renovate[bot]' })._tag).toBe('Err')
  })
})
