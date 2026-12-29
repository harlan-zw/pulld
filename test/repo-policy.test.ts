import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluateMergeRiskFloor } from '../src/presets/merge-risk.ts'
import { BUILTIN_REVIEW_POLICIES } from '../src/presets/policy.ts'
import { assessPullRequest } from '../src/presets/scoring.ts'
import {
  autoMergeEligibilityInstruction,
  defaultRepoPulldConfig,
  describeUnknownSettings,
  FLEET_NEEDS_YOU_MARKER,
  loadEffectiveRepoPulldConfig,
  loadEffectiveRepoPulldConfigFromReader,
  loadRepoPulldConfig,
  parseRepoPulldConfigYaml,
  renderFleetNeedsYouDigest,
  resolveZeroTouchDefaults,
} from '../src/repo-policy.ts'
import { ok } from '../src/types.ts'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-repo-policy-'))
  tempDirs.push(dir)
  return dir
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('parseRepoPulldConfigYaml', () => {
  it('defaults to balanced policy for empty or comment-only YAML', () => {
    for (const text of ['', '   \n  ', '# only a comment\n']) {
      const parsed = parseRepoPulldConfigYaml(text)
      expect(parsed._tag).toBe('Ok')
      if (parsed._tag === 'Ok') {
        expect(parsed.value.policy).toEqual(BUILTIN_REVIEW_POLICIES.balanced)
        expect(parsed.value.verify).toBeUndefined()
      }
    }
  })

  it('parses preset policy and all optional top-level repository fields', () => {
    const parsed = parseRepoPulldConfigYaml([
      'preset: strict',
      'verify: pnpm check',
      'reviewPrompt: Focus on concurrency safety.',
      'inlineFollowUps: true',
      'allowPushToPrBranch: false',
      'autoRepair: true',
      'autoMerge: true',
      'prConformance: true',
      'agent: codex',
      'model: gpt-5-codex',
      'protectedPaths:',
      '  - src/auth/**',
      '  - relay/**',
      '  - src/auth/**',
      'aiPolicyUrl: https://harlanzw.com/blog/ai-in-open-source',
      'labels:',
      '  ready: ship-it',
    ].join('\n'))

    expect(parsed._tag).toBe('Ok')
    if (parsed._tag === 'Ok') {
      expect(parsed.value.policy.preset).toBe('strict')
      expect(parsed.value.policy.labels.ready).toBe('ship-it')
      expect(parsed.value.verify).toBe('pnpm check')
      expect(parsed.value.reviewPrompt).toBe('Focus on concurrency safety.')
      expect(parsed.value.inlineFollowUps).toBe(true)
      expect(parsed.value.allowPushToPrBranch).toBe(false)
      expect(parsed.value.autoRepair).toBe(true)
      expect(parsed.value.autoMerge).toBe(true)
      expect(parsed.value.prConformance).toBe(true)
      expect(parsed.value.agent).toBe('codex')
      expect(parsed.value.model).toBe('gpt-5-codex')
      expect(parsed.value.protectedPaths).toEqual(['src/auth/**', 'relay/**'])
      expect(parsed.value.aiPolicyUrl).toBe('https://harlanzw.com/blog/ai-in-open-source')
    }
  })

  it('rejects invalid YAML and malformed top-level fields', () => {
    expect(parseRepoPulldConfigYaml('preset: [unclosed')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('- list-root')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('agent: unknown-cli')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('verify: "pnpm test\\nrm -rf /"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('autoMerge: "yes"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('inlineFollowUps: 1')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('allowPushToPrBranch: "true"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('autoRepair: "true"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('protectedPaths: [123]')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('preset: does-not-exist')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance: "yes"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  authors: harlan-zw')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  authors: [""]')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  authors: ["bad\\u0000user"]')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  unknownKey: true')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: http://harlanzw.com/blog/ai-in-open-source')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: javascript:alert(1)')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: "https://harlanzw.com/blog (bad)"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: "https://harlanzw.com/blog[bad]"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: "https://user:pass@harlanzw.com/blog"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('aiPolicyUrl: 123')._tag).toBe('Err')

    const withAuthors = parseRepoPulldConfigYaml([
      'prConformance:',
      '  authors:',
      '    - harlan-zw',
      '    - bot-user',
      '    - harlan-zw',
    ].join('\n'))
    expect(withAuthors._tag).toBe('Ok')
    if (withAuthors._tag === 'Ok')
      expect(withAuthors.value.prConformance).toEqual({ authors: ['harlan-zw', 'bot-user'] })

    const disabled = parseRepoPulldConfigYaml('prConformance: false\n')
    expect(disabled._tag).toBe('Ok')
    if (disabled._tag === 'Ok')
      expect(disabled.value.prConformance).toBe(false)

    const customized = parseRepoPulldConfigYaml([
      'prConformance:',
      '  authors: [harlan-zw]',
      '  template: .github/CUSTOM_PR.md',
      '  disclosure: "> 🤖 AI disclosure: Custom bot."',
      '  forbidVerificationSection: false',
      '  conventionalTitle: false',
    ].join('\n'))
    expect(customized._tag).toBe('Ok')
    if (customized._tag === 'Ok') {
      expect(customized.value.prConformance).toEqual({
        authors: ['harlan-zw'],
        template: '.github/CUSTOM_PR.md',
        disclosure: '> 🤖 AI disclosure: Custom bot.',
        forbidVerificationSection: false,
        conventionalTitle: false,
      })
    }

    expect(parseRepoPulldConfigYaml('prConformance:\n  template: ../escape.md')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  template: /etc/passwd')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  forbidVerificationSection: "no"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  conventionalTitle: "yes"')._tag).toBe('Err')
    expect(parseRepoPulldConfigYaml('prConformance:\n  disclosure: "line1\\nline2"')._tag).toBe('Err')
  })
})

describe('settings that no code reads', () => {
  const unknown = (yaml: string) => {
    const config = parseRepoPulldConfigYaml(yaml)
    return config._tag === 'Ok' ? config.value.unknownSettings : config
  }

  it('are named with their place, and the rest of the file still counts', () => {
    const config = parseRepoPulldConfigYaml('version: 1\npreset: strict\ngate:\n  skipProseOnly: true\n  directionMode: live\nchecks:\n  - id: ui\nreview:\n  mergeRisk:\n    ignorePath: [a]\n')
    expect(config).toMatchObject({ _tag: 'Ok', value: { policy: { preset: 'strict' }, skipProseOnly: true, unknownSettings: ['gate.directionMode', 'checks', 'review.mergeRisk.ignorePath'] } })
  })

  it('cannot break the log', () => {
    const [name] = unknown(`"a\\n::error::${'x'.repeat(200)}": 1\n`) as string[]
    expect(name).toMatch(/^a\?\?\?error\?\?x+$/)
    expect(name!.length).toBeLessThanOrEqual(60)
  })

  it('are none in our own examples and guides', async () => {
    expect(unknown('allowSkipReview: false\n')).toBeUndefined()
    const presets = (await readdir('examples/presets')).map(file => `examples/presets/${file}`)
    for (const file of ['.pulld.yaml', 'examples/pulld-mdream.yaml', ...presets])
      expect(unknown(await readFile(file, 'utf8')), file).toBeUndefined()
    for (const file of ['docs/guides/workflows.md', 'docs/review-a-pull-request.md']) {
      for (const [, yaml] of (await readFile(file, 'utf8')).matchAll(/```yaml\n((?:preset|gate|mergeRisk|optionalChecks|outsideAuthors):[\s\S]*?)```/g))
        expect(unknown(yaml!), file).toBeUndefined()
    }
  })

  it('say which nested file they are in', async () => {
    const files: Record<string, string> = { '.pulld.yaml': 'checks: []\n', 'docs/.pulld.yaml': 'gates: {}\n' }
    const config = await loadEffectiveRepoPulldConfigFromReader(['docs/a.md', 'src/a.ts'], async path => ok(files[path] ?? null))
    expect(config).toMatchObject({ _tag: 'Ok', value: { unknownSettings: ['checks', 'gates (docs/.pulld.yaml)'] } })
  })

  it('make one sentence', () => {
    expect(describeUnknownSettings(undefined)).toBeUndefined()
    expect(describeUnknownSettings(['checks'])).toBe('Pulldemon does not know this setting in .pulld.yaml, so it does nothing: checks.')
    expect(describeUnknownSettings(Array.from({ length: 22 }, (_, index) => `a${index}`))).toMatch(/^Pulldemon does not know these settings in \.pulld\.yaml, so they do nothing: a0, .*a19 and 2 more\.$/)
  })
})

describe('loadRepoPulldConfig', () => {
  it('returns default balanced config when .pulld.yaml is absent', async () => {
    const dir = await createTempDir()
    const result = await loadRepoPulldConfig(dir)
    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok')
      expect(result.value).toEqual(defaultRepoPulldConfig())
  })

  it('reads .pulld.yaml from workspace when baseRef is omitted and rejects symlinks', async () => {
    const dir = await createTempDir()
    await writeFile(join(dir, '.pulld.yaml'), 'preset: frugal\nverify: pnpm test\n', 'utf8')
    const okResult = await loadRepoPulldConfig(dir)
    expect(okResult._tag).toBe('Ok')
    if (okResult._tag === 'Ok') {
      expect(okResult.value.policy.preset).toBe('frugal')
      expect(okResult.value.verify).toBe('pnpm test')
    }

    const linkDir = await createTempDir()
    await writeFile(join(linkDir, 'other.yaml'), 'preset: rapid\n', 'utf8')
    await symlink(join(linkDir, 'other.yaml'), join(linkDir, '.pulld.yaml'))
    const symlinkResult = await loadRepoPulldConfig(linkDir)
    expect(symlinkResult._tag).toBe('Err')
  })

  it('reads .pulld.yaml strictly from baseRef so PR edits cannot escalate policy', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await writeFile(
      join(dir, '.pulld.yaml'),
      'preset: strict\nverify: pnpm check\nautoMerge: false\nprotectedPaths:\n  - relay/**\n',
      'utf8',
    )
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: add base policy'])

    // Untrusted PR branch tries to weaken preset, enable autoMerge, and hijack verify command
    await git(dir, ['checkout', '-b', 'pr/untrusted'])
    await writeFile(
      join(dir, '.pulld.yaml'),
      'preset: rapid\nverify: echo pwned\nautoMerge: true\nallowPushToPrBranch: true\nautoRepair: true\n',
      'utf8',
    )
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: weaken policy on PR branch'])
    // Also mutate working tree further
    await writeFile(join(dir, '.pulld.yaml'), 'preset: rapid\nautoMerge: true\n', 'utf8')

    const fromBase = await loadRepoPulldConfig(dir, 'main')
    expect(fromBase._tag).toBe('Ok')
    if (fromBase._tag === 'Ok') {
      expect(fromBase.value.policy.preset).toBe('strict')
      expect(fromBase.value.verify).toBe('pnpm check')
      expect(fromBase.value.autoMerge).toBe(false)
      expect(fromBase.value.allowPushToPrBranch).toBeUndefined()
      expect(fromBase.value.autoRepair).toBeUndefined()
      expect(fromBase.value.protectedPaths).toEqual(['relay/**'])
    }
  })

  it('ignores PR-added .pulld.yaml when baseRef has no .pulld.yaml', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await writeFile(join(dir, 'README.md'), '# demo\n', 'utf8')
    await git(dir, ['add', 'README.md'])
    await git(dir, ['commit', '-m', 'chore: init'])

    await git(dir, ['checkout', '-b', 'pr/adds-policy'])
    await writeFile(join(dir, '.pulld.yaml'), 'preset: rapid\nautoMerge: true\n', 'utf8')
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: add malicious policy'])

    const fromBase = await loadRepoPulldConfig(dir, 'main')
    expect(fromBase._tag).toBe('Ok')
    if (fromBase._tag === 'Ok') {
      expect(fromBase.value.policy.preset).toBe('balanced')
      expect(fromBase.value.autoMerge).toBeUndefined()
    }
  })

  it('fails closed on invalid, missing, or empty baseRef', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await writeFile(join(dir, '.pulld.yaml'), 'preset: rapid\n', 'utf8')
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: init'])

    expect((await loadRepoPulldConfig(dir, ''))._tag).toBe('Err')
    expect((await loadRepoPulldConfig(dir, '--option'))._tag).toBe('Err')
    expect((await loadRepoPulldConfig(dir, 'does-not-exist'))._tag).toBe('Err')
  })

  it('rejects symlink .pulld.yaml committed in baseRef', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await writeFile(join(dir, 'real.yaml'), 'preset: rapid\n', 'utf8')
    await symlink('real.yaml', join(dir, '.pulld.yaml'))
    await git(dir, ['add', 'real.yaml', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: add symlink policy'])

    const result = await loadRepoPulldConfig(dir, 'main')
    expect(result._tag).toBe('Err')
  })

  it('resolves slash-containing baseRef like release/v1 via origin/release/v1 and ignores same-named tags', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await writeFile(join(dir, '.pulld.yaml'), 'preset: strict\n', 'utf8')
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: add release policy'])
    await git(dir, ['update-ref', 'refs/remotes/origin/release/v1', 'HEAD'])

    const result = await loadRepoPulldConfig(dir, 'release/v1')
    expect(result._tag).toBe('Ok')
    if (result._tag === 'Ok')
      expect(result.value.policy.name).toBe('strict')

    // A tag with the same name as a branch (or explicit refs/tags/*) must never supply policy
    await git(dir, ['checkout', '-b', 'pr/evil-tag'])
    await writeFile(join(dir, '.pulld.yaml'), 'preset: rapid\nautoRepair: true\nallowPushToPrBranch: true\n', 'utf8')
    await git(dir, ['add', '.pulld.yaml'])
    await git(dir, ['commit', '-m', 'chore: evil tag policy'])
    await git(dir, ['tag', 'main'])

    const branchResult = await loadRepoPulldConfig(dir, 'main')
    expect(branchResult._tag).toBe('Ok')
    if (branchResult._tag === 'Ok') {
      expect(branchResult.value.policy.name).toBe('strict')
      expect(branchResult.value.autoRepair).toBeUndefined()
    }
    expect((await loadRepoPulldConfig(dir, 'refs/tags/main'))._tag).toBe('Err')

    // Even a tag literally named refs/heads/spoofed cannot fool exact branch ref lookup
    await git(dir, ['tag', 'refs/heads/spoofed'])
    expect((await loadRepoPulldConfig(dir, 'spoofed'))._tag).toBe('Err')

    // Literal GitHub branch names starting with "origin/" never fall back to another branch's tracking ref
    await git(dir, ['update-ref', 'refs/remotes/origin/main', 'refs/heads/main'])
    expect((await loadRepoPulldConfig(dir, 'origin/main', { literalBranchName: true }))._tag).toBe('Err')
    await git(dir, ['update-ref', 'refs/heads/origin/main', 'refs/heads/pr/evil-tag'])
    const literalOriginBranch = await loadRepoPulldConfig(dir, 'origin/main', { literalBranchName: true })
    expect(literalOriginBranch._tag).toBe('Ok')
    if (literalOriginBranch._tag === 'Ok')
      expect(literalOriginBranch.value.policy.name).toBe('rapid')
  })

  it('loads root and nested policy layers strictly from an explicit commitSha even when branch ref or working tree differs', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await mkdir(join(dir, 'packages/billing'), { recursive: true })
    await writeFile(join(dir, '.pulld.yaml'), 'preset: balanced\nclassifierMode: enforce\n', 'utf8')
    await writeFile(join(dir, 'packages/billing/.pulld.yaml'), 'classifierMode: observe\n', 'utf8')
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'chore: base commit with observe nested policy'])
    const { stdout: observeCommitRaw } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' })
    const observeCommit = observeCommitRaw.trim()

    // Move local main forward to enforce everywhere, and also inject a working-tree nested override.
    await writeFile(join(dir, 'packages/billing/.pulld.yaml'), 'classifierMode: enforce\n', 'utf8')
    await git(dir, ['add', '.'])
    await git(dir, ['commit', '-m', 'chore: newer local main with enforce nested policy'])
    await mkdir(join(dir, 'packages/ui'), { recursive: true })
    await writeFile(join(dir, 'packages/ui/.pulld.yaml'), 'preset: rapid\nclassifierMode: enforce\n', 'utf8')

    // Loading from explicit commitSha reads both root and nested policy strictly from observeCommit.
    const pinnedRoot = await loadRepoPulldConfig(dir, undefined, { commitSha: observeCommit })
    expect(pinnedRoot._tag).toBe('Ok')
    if (pinnedRoot._tag === 'Ok')
      expect(pinnedRoot.value.classifierMode).toBe('enforce')

    const pinnedLayered = await loadEffectiveRepoPulldConfig(
      dir,
      'main',
      ['packages/billing/charge.ts', 'packages/ui/button.ts'],
      { commitSha: observeCommit },
    )
    expect(pinnedLayered._tag).toBe('Ok')
    if (pinnedLayered._tag === 'Ok') {
      expect(pinnedLayered.value.classifierMode).toBe('observe')
      expect(pinnedLayered.value.policy.name).toBe('balanced')
    }

    // Unknown or invalid commitSha fails closed.
    expect((await loadRepoPulldConfig(dir, undefined, { commitSha: '0'.repeat(40) }))._tag).toBe('Err')
    expect((await loadEffectiveRepoPulldConfig(dir, 'main', ['src/a.ts'], { commitSha: 'not-a-sha' }))._tag).toBe('Err')

    // Mode-aware auto-merge instructions match repository and label opt-in paths.
    expect(autoMergeEligibilityInstruction('enforce')).toContain('soft-floor Reviewable within 2x limits')
    expect(autoMergeEligibilityInstruction('observe')).not.toContain('soft-floor Reviewable')
  })
})

describe('resolveZeroTouchDefaults', () => {
  const baseConfig = defaultRepoPulldConfig()

  it('routes pull_request and pull_request_target to pr_review with optional custom reviewPrompt', () => {
    const pr = resolveZeroTouchDefaults({ eventName: 'pull_request', config: baseConfig })
    expect(pr).not.toBeNull()
    expect(pr?.trigger).toBe('pr_review')
    expect(pr?.priority).toBe(10)
    expect(pr?.allowedOutputs).toEqual(['post_review', 'comment'])
    expect(pr?.prompt).toContain('post_review')

    const custom = resolveZeroTouchDefaults({
      eventName: 'pull_request_target',
      config: { ...baseConfig, reviewPrompt: 'Custom security checklist.' },
    })
    expect(custom?.trigger).toBe('pr_review')
    expect(custom?.prompt).toBe('Custom security checklist.')

    const autoMerge = resolveZeroTouchDefaults({
      eventName: 'pull_request',
      config: { ...baseConfig, autoMerge: true },
    })
    expect(autoMerge?.allowedOutputs).toEqual(['post_review', 'comment', 'enable_auto_merge'])
    expect(autoMerge?.prompt).toContain('correctness')
    expect(autoMerge?.prompt).toContain('value (0 to 100), valueSignals (impact, craft, proof)')
    expect(autoMerge?.prompt).toContain('Emit enable_auto_merge only when zero blocking or advisory findings exist and mergeRiskFloor is Contained.')
    expect(pr?.prompt).not.toContain('enable_auto_merge')

    const enforceAutoMerge = resolveZeroTouchDefaults({
      eventName: 'pull_request',
      config: { ...baseConfig, autoMerge: true, classifierMode: 'enforce' },
    })
    expect(enforceAutoMerge?.allowedOutputs).toEqual(['post_review', 'comment', 'enable_auto_merge'])
    expect(enforceAutoMerge?.prompt).toContain('Classifier policy mode is enforce:')
    expect(enforceAutoMerge?.prompt).toContain('soft-floor Reviewable within 2x limits')

    const strictPr = resolveZeroTouchDefaults({
      eventName: 'pull_request',
      config: { policy: BUILTIN_REVIEW_POLICIES.strict },
    })
    expect(strictPr?.prompt).toContain('correctness, security, regression')
  })

  it('routes pull_request labeled pulld:repair to repair, pulld:review to pr_review, and skips unrelated labels', () => {
    const repair = resolveZeroTouchDefaults({
      eventName: 'pull_request',
      eventAction: 'labeled',
      labelName: 'pulld:repair',
      config: { ...baseConfig, verify: 'pnpm test' },
    })
    expect(repair).not.toBeNull()
    expect(repair?.trigger).toBe('repair')
    expect(repair?.priority).toBe(15)
    expect(repair?.allowedOutputs).toEqual(['propose_patch', 'comment'])
    expect(repair?.prompt).toContain('propose_patch')
    expect(repair?.prompt).toContain('pnpm test')

    const review = resolveZeroTouchDefaults({
      eventName: 'pull_request_target',
      eventAction: 'labeled',
      labelName: 'pulld:review',
      config: baseConfig,
    })
    expect(review?.trigger).toBe('pr_review')
    expect(review?.allowedOutputs).toEqual(['post_review', 'comment'])

    const unrelated = resolveZeroTouchDefaults({
      eventName: 'pull_request',
      eventAction: 'labeled',
      labelName: 'documentation',
      config: baseConfig,
    })
    expect(unrelated).toBeNull()
  })

  it('routes pull_request_review_comment to review_comment with reply_review_comment output', () => {
    const res = resolveZeroTouchDefaults({ eventName: 'pull_request_review_comment', config: baseConfig })
    expect(res).not.toBeNull()
    expect(res?.trigger).toBe('review_comment')
    expect(res?.priority).toBe(15)
    expect(res?.allowedOutputs).toEqual(['reply_review_comment', 'comment'])
  })

  it('routes issue_comment commands and skips comments without a recognized command', () => {
    const repair = resolveZeroTouchDefaults({
      eventName: 'issue_comment',
      commandKind: 'repair',
      config: { ...baseConfig, verify: 'pnpm check' },
    })
    expect(repair?.trigger).toBe('repair')
    expect(repair?.priority).toBe(15)
    expect(repair?.allowedOutputs).toEqual(['propose_patch', 'comment'])
    expect(repair?.prompt).toContain('pnpm check')

    const review = resolveZeroTouchDefaults({
      eventName: 'issue_comment',
      commandKind: 'review',
      config: baseConfig,
    })
    expect(review?.trigger).toBe('pr_review')
    expect(review?.priority).toBe(15)
    expect(review?.allowedOutputs).toEqual(['post_review', 'comment'])

    const reviewFull = resolveZeroTouchDefaults({
      eventName: 'issue_comment',
      commandKind: 'review full',
      config: baseConfig,
    })
    expect(reviewFull?.trigger).toBe('pr_review')
    expect(reviewFull?.priority).toBe(15)
    expect(reviewFull?.allowedOutputs).toEqual(['post_review', 'comment'])
    expect(reviewFull?.prompt).toContain('full pull request diff')

    expect(resolveZeroTouchDefaults({ eventName: 'issue_comment', config: baseConfig })).toBeNull()
    expect(resolveZeroTouchDefaults({ eventName: 'issue_comment', commandKind: 'status', config: baseConfig })).toBeNull()
  })

  it('routes issues opened and labeled events, skipping unrelated labels with null', () => {
    const opened = resolveZeroTouchDefaults({
      eventName: 'issues',
      eventAction: 'opened',
      config: baseConfig,
    })
    expect(opened?.trigger).toBe('issue_opened')
    expect(opened?.priority).toBe(0)
    expect(opened?.allowedOutputs).toEqual(['triage_issue', 'set_labels', 'comment'])
    expect(opened?.prompt).toContain('triage_issue')

    const readyLabeled = resolveZeroTouchDefaults({
      eventName: 'issues',
      eventAction: 'labeled',
      labelName: 'ready',
      config: baseConfig,
    })
    expect(readyLabeled?.trigger).toBe('issue_opened')
    expect(readyLabeled?.priority).toBe(5)
    expect(readyLabeled?.allowedOutputs).toEqual(['propose_patch', 'comment'])

    const pulldImplement = resolveZeroTouchDefaults({
      eventName: 'issues',
      eventAction: 'labeled',
      labelName: 'pulld:implement',
      config: baseConfig,
    })
    expect(pulldImplement?.trigger).toBe('issue_opened')
    expect(pulldImplement?.priority).toBe(5)
    expect(pulldImplement?.allowedOutputs).toEqual(['propose_patch', 'comment'])

    const customReadyConfig = parseRepoPulldConfigYaml('labels:\n  ready: agent-ready\n')
    expect(customReadyConfig._tag).toBe('Ok')
    if (customReadyConfig._tag === 'Ok') {
      const matched = resolveZeroTouchDefaults({
        eventName: 'issues',
        eventAction: 'labeled',
        labelName: 'AGENT-READY',
        config: customReadyConfig.value,
      })
      expect(matched?.trigger).toBe('issue_opened')
      expect(matched?.allowedOutputs).toEqual(['propose_patch', 'comment'])
    }

    expect(resolveZeroTouchDefaults({
      eventName: 'issues',
      eventAction: 'labeled',
      labelName: 'bug',
      config: baseConfig,
    })).toBeNull()

    expect(resolveZeroTouchDefaults({
      eventName: 'issues',
      eventAction: 'closed',
      config: baseConfig,
    })).toBeNull()
  })

  it('routes workflow_run and release events and returns null for unknown events', () => {
    const ci = resolveZeroTouchDefaults({ eventName: 'workflow_run', config: baseConfig })
    expect(ci?.trigger).toBe('ci_failure')
    expect(ci?.priority).toBe(5)
    expect(ci?.allowedOutputs).toEqual(['propose_patch', 'comment'])

    const rel = resolveZeroTouchDefaults({ eventName: 'release', config: baseConfig })
    expect(rel?.trigger).toBe('post_release')
    expect(rel?.priority).toBe(5)
    expect(rel?.allowedOutputs).toEqual(['propose_patch', 'create_issue', 'comment'])

    expect(resolveZeroTouchDefaults({ eventName: 'push', config: baseConfig })).toBeNull()
    expect(resolveZeroTouchDefaults({ config: baseConfig })).toBeNull()
  })
})

describe('renderFleetNeedsYouDigest', () => {
  const containedFloor = evaluateMergeRiskFloor(
    [
      { path: 'src/util.ts', status: 'modified', additions: 10, deletions: 2, previousFilename: null },
      { path: 'test/util.test.ts', status: 'modified', additions: 15, deletions: 0, previousFilename: null },
    ],
    BUILTIN_REVIEW_POLICIES.balanced.mergeRisk,
  )
  const sensitiveFloor = evaluateMergeRiskFloor(
    [
      { path: 'src/auth/token.ts', status: 'modified', additions: 25, deletions: 5, previousFilename: null },
      { path: 'test/auth.test.ts', status: 'modified', additions: 20, deletions: 0, previousFilename: null },
    ],
    BUILTIN_REVIEW_POLICIES.balanced.mergeRisk,
  )

  it('renders a queue-clear digest when empty or when no PRs need human attention', () => {
    const fastAssessment = assessPullRequest({
      worth: 3,
      floor: containedFloor,
      ciStatus: 'passing',
      hasTargetedTest: true,
      mergeProofEligible: true,
    })
    expect(fastAssessment.needsYou).toBe(false)

    const emptyDigest = renderFleetNeedsYouDigest([], { updatedAt: '2026-12-06T08:00:00Z' })
    expect(emptyDigest).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(emptyDigest).toContain('🟢 **Queue clear**')
    expect(emptyDigest).toContain('<sub>pulld fleet digest · updated 2026-12-06T08:00:00Z</sub>')

    const filteredDigest = renderFleetNeedsYouDigest([
      { repo: 'harlan-zw/pulld', prNumber: 7, assessment: fastAssessment },
    ])
    expect(filteredDigest).toContain('🟢 **Queue clear**')
    expect(filteredDigest).not.toContain('harlan-zw/pulld#7')
  })

  it('ranks needs-you PRs deterministically, formats code-span PR refs, and sanitizes cells', () => {
    const criticalPr = assessPullRequest({
      worth: 5,
      floor: sensitiveFloor,
      ciStatus: 'passing',
      hasTargetedTest: true,
      mergeProofEligible: true,
    })
    const mediumReviewPr = assessPullRequest({
      worth: 3,
      floor: containedFloor,
      ciStatus: 'passing',
      hasTargetedTest: true,
      mergeProofEligible: false,
    })
    const sameValueHigherPriorityPr = assessPullRequest({
      worth: 3,
      floor: containedFloor,
      ciStatus: 'passing',
      hasTargetedTest: true,
      mergeProofEligible: false,
    })
    const fastPr = assessPullRequest({
      worth: 4,
      floor: containedFloor,
      ciStatus: 'passing',
      hasTargetedTest: true,
      mergeProofEligible: true,
    })

    const digest = renderFleetNeedsYouDigest(
      [
        { repo: 'harlan-zw/low-prio', prNumber: 9, assessment: mediumReviewPr, fleetPriority: 2 },
        { repo: 'harlan-zw/fast-repo', prNumber: 3, assessment: fastPr, fleetPriority: 4 },
        {
          repo: 'harlan-zw/high-prio',
          prNumber: 42,
          assessment: {
            ...sameValueHigherPriorityPr,
            reason: 'Check pipe | and <!-- hidden -->\nnext line',
          },
          fleetPriority: 4,
        },
        { repo: 'harlan-zw/core', prNumber: 12, assessment: criticalPr, fleetPriority: 3 },
      ],
      { updatedAt: '2026-12-06T08:30:00Z' },
    )

    expect(digest).toContain(FLEET_NEEDS_YOU_MARKER)
    expect(digest).toContain('🟠 **3 pull requests need you**')
    expect(digest).toContain('| Repo | PR | Verdict | Value | Reason |')
    expect(digest).not.toContain('harlan-zw/fast-repo#3')
    expect(digest).toContain('`harlan-zw/core#12`')
    expect(digest).toContain('`harlan-zw/high-prio#42`')
    expect(digest).toContain('`harlan-zw/low-prio#9`')
    expect(digest).toContain('Check pipe \\| and hidden next line')
    expect(digest).not.toContain('<!-- hidden -->')
    expect(digest).toContain('<sub>pulld fleet digest · updated 2026-12-06T08:30:00Z</sub>')

    const coreIdx = digest.indexOf('`harlan-zw/core#12`')
    const highPrioIdx = digest.indexOf('`harlan-zw/high-prio#42`')
    const lowPrioIdx = digest.indexOf('`harlan-zw/low-prio#9`')
    expect(coreIdx).toBeLessThan(highPrioIdx)
    expect(highPrioIdx).toBeLessThan(lowPrioIdx)

    const singleDigest = renderFleetNeedsYouDigest([
      { repo: 'harlan-zw/core', prNumber: 12, assessment: criticalPr },
    ])
    expect(singleDigest).toContain('🟠 **1 pull request needs you**')
    expect(singleDigest).toContain('<sub>pulld fleet digest</sub>')

    const linkedDigest = renderFleetNeedsYouDigest([
      {
        repo: 'harlan-zw/core',
        prNumber: 12,
        url: 'https://github.com/harlan-zw/core/pull/12',
        assessment: criticalPr,
      },
      {
        repo: 'harlan-zw/unsafe',
        prNumber: 13,
        url: 'javascript:alert(1)',
        assessment: mediumReviewPr,
      },
      {
        repo: 'harlan-zw/http-only',
        prNumber: 14,
        url: 'http://github.com/harlan-zw/http-only/pull/14',
        assessment: mediumReviewPr,
      },
    ])
    expect(linkedDigest).toContain('| `harlan-zw/core` | [harlan-zw/core#12](https://github.com/harlan-zw/core/pull/12) |')
    expect(linkedDigest).toContain('| `harlan-zw/unsafe` | `harlan-zw/unsafe#13` |')
    expect(linkedDigest).toContain('| `harlan-zw/http-only` | `harlan-zw/http-only#14` |')
    expect(linkedDigest).not.toContain('javascript:')
  })
})
