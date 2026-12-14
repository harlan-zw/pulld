import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkPrConformance,
  CONVENTIONAL_TITLE_PATTERN,
  fetchCommunityProfilePrTemplate,
  formatPrConformancePromptInstructions,
  formatPrPatchDisclosure,
  formatPrPatchPromptInstructions,
  isPrConformanceAuthorAllowed,
  loadRepoPrTemplate,
  MAX_PR_TITLE_LENGTH,
  PR_CONFORMANCE_DEFAULT_TEMPLATE,
  PR_CONFORMANCE_DISCLOSURE,
  resolvePrConformanceAuthors,
} from '../src/pr-conformance.ts'

const execFileAsync = promisify(execFile)

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-pr-conformance-'))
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

const VALID_DEFAULT_BODY = [
  '### 🔗 Linked issue',
  '',
  'Closes #42',
  '',
  '### ❓ Type of change',
  '',
  '- [ ] 📖 Documentation',
  '- [x] 🐞 Bug fix',
  '- [ ] 👌 Enhancement',
  '- [ ] ✨ New feature',
  '- [ ] 🧹 Chore',
  '- [ ] ⚠️ Breaking change',
  '',
  '### 📚 Description',
  '',
  'Fixes a race condition when concurrent daemon workers claim the same pull request job.',
].join('\n')

describe('checkPrConformance', () => {
  it('passes a conforming Conventional Commit title and default template body', () => {
    const result = checkPrConformance({
      title: 'fix(daemon): prevent duplicate job claims',
      body: VALID_DEFAULT_BODY,
    })

    expect(result.conforms).toBe(true)
    expect(result.violations).toEqual([])
    expect(result.requiredHeadings).toEqual([
      '🔗 Linked issue',
      '❓ Type of change',
      '📚 Description',
    ])
    expect(result.effectiveTemplate).toBe(PR_CONFORMANCE_DEFAULT_TEMPLATE)
  })

  it('supports scoped, breaking, and emoji-free heading variants without false positives', () => {
    expect(CONVENTIONAL_TITLE_PATTERN.test('feat(api)!: drop legacy endpoint')).toBe(true)
    expect(CONVENTIONAL_TITLE_PATTERN.test('chore: bump lockfile')).toBe(true)

    const bodyWithoutEmojis = [
      '### Linked issue',
      '',
      'None',
      '',
      '### Type of Change',
      '',
      '- [X] ✨ New feature',
      '',
      '### Description',
      '',
      'Adds structured pull request conformance checking for repository templates.',
    ].join('\n')

    const result = checkPrConformance({
      title: 'feat(conformance)!: enforce PR template sections',
      body: bodyWithoutEmojis,
    })

    expect(result.conforms).toBe(true)
    expect(result.violations).toEqual([])
  })

  it('reports title_format, title_length, and title_trailing_period violations', () => {
    const badFormat = checkPrConformance({
      title: 'Update PR checker',
      body: VALID_DEFAULT_BODY,
    })
    expect(badFormat.conforms).toBe(false)
    expect(badFormat.violations.map(v => v.code)).toEqual(['title_format'])

    const tooLongWithPeriod = checkPrConformance({
      title: `feat(conformance): ${'a'.repeat(MAX_PR_TITLE_LENGTH)}.`,
      body: VALID_DEFAULT_BODY,
    })
    expect(tooLongWithPeriod.conforms).toBe(false)
    expect(tooLongWithPeriod.violations.map(v => v.code)).toEqual([
      'title_length',
      'title_trailing_period',
    ])

    const exactLimitTitle = `feat: ${'a'.repeat(MAX_PR_TITLE_LENGTH - 6)}`
    expect(exactLimitTitle.length).toBe(MAX_PR_TITLE_LENGTH)
    expect(checkPrConformance({ title: exactLimitTitle, body: VALID_DEFAULT_BODY }).conforms).toBe(true)
  })

  it('reports missing headings, unchecked checkbox, forbidden verification section, and empty description', () => {
    const emptyUnfilled = checkPrConformance({
      title: 'fix: handle empty body',
      body: PR_CONFORMANCE_DEFAULT_TEMPLATE,
    })
    expect(emptyUnfilled.conforms).toBe(false)
    expect(emptyUnfilled.violations.map(v => v.code)).toEqual([
      'body_unchecked_type',
      'body_empty_description',
    ])

    const missingAndVerification = checkPrConformance({
      title: 'fix: clean up summary',
      body: [
        '### 📚 Description',
        '',
        'Fixes the retry timer so stalled jobs recover within one minute.',
        '',
        '### ✅ Test Plan',
        '',
        'Ran unit tests locally.',
      ].join('\n'),
    })
    expect(missingAndVerification.conforms).toBe(false)
    const codes = missingAndVerification.violations.map(v => v.code)
    expect(codes).toContain('body_missing_heading')
    expect(codes).toContain('body_unchecked_type')
    expect(codes).toContain('body_verification_section')

    for (const forbidden of [
      '## Verification',
      '### 🧪 Testing',
      '## QA',
      '#### Manual Testing',
    ]) {
      const check = checkPrConformance({
        title: 'fix: tighten validation',
        body: `${VALID_DEFAULT_BODY}\n\n${forbidden}\n\nRan vitest.`,
      })
      expect(check.violations.map(v => v.code), forbidden).toContain('body_verification_section')
    }
  })

  it('ignores verification headings inside fenced code blocks and rejects empty Description even with linked issue', () => {
    const fencedVerification = checkPrConformance({
      title: 'docs: document template rules',
      body: [
        VALID_DEFAULT_BODY,
        '',
        '```markdown',
        '## Verification',
        'Example forbidden heading inside code block.',
        '```',
      ].join('\n'),
    })
    expect(fencedVerification.conforms).toBe(true)

    const emptyDescriptionSection = checkPrConformance({
      title: 'fix: close issue without description',
      body: [
        '### 🔗 Linked issue',
        '',
        'Resolves #1234567890',
        '',
        '### ❓ Type of change',
        '',
        '- [x] 🐞 Bug fix',
        '',
        '### 📚 Description',
        '',
        '<!-- why this is needed, then 1 to 2 sentences on what changed -->',
        PR_CONFORMANCE_DISCLOSURE,
      ].join('\n'),
    })
    expect(emptyDescriptionSection.conforms).toBe(false)
    expect(emptyDescriptionSection.violations.map(v => v.code)).toEqual(['body_empty_description'])
  })

  it('uses custom repo template headings, ignores optional Breaking Changes / Migration headings, and skips default checkbox requirement', () => {
    const customTemplate = [
      '## Summary',
      '',
      '<!-- explain the change -->',
      '',
      '## Motivation',
      '',
      '## ⚠️ Breaking Changes',
      '',
      '## Migration Guide',
    ].join('\n')

    const validCustom = checkPrConformance({
      title: 'refactor: simplify template parser',
      body: [
        '## Summary',
        '',
        'Simplifies heading normalization in the conformance checker.',
        '',
        '## Motivation',
        '',
        'Reduces false positives on repositories with custom templates.',
      ].join('\n'),
      templateText: customTemplate,
    })

    expect(validCustom.conforms).toBe(true)
    expect(validCustom.requiredHeadings).toEqual(['Summary', 'Motivation'])
    expect(validCustom.effectiveTemplate).toBe(customTemplate)

    const missingMotivation = checkPrConformance({
      title: 'refactor: simplify template parser',
      body: '## Summary\n\nSimplifies heading normalization in the conformance checker.',
      templateText: customTemplate,
    })
    expect(missingMotivation.conforms).toBe(false)
    expect(missingMotivation.violations.map(v => v.code)).toEqual(['body_missing_heading'])
  })
})

describe('loadRepoPrTemplate', () => {
  it('loads standard template paths in priority order from workspace and rejects symlinks', async () => {
    const dir = await createTempDir()
    expect(await loadRepoPrTemplate(dir)).toBeNull()

    await mkdir(join(dir, 'docs'), { recursive: true })
    await writeFile(join(dir, 'docs', 'PULL_REQUEST_TEMPLATE.md'), '## Docs Template\n', 'utf8')
    expect(await loadRepoPrTemplate(dir)).toBe('## Docs Template\n')

    await mkdir(join(dir, '.github'), { recursive: true })
    await writeFile(join(dir, '.github', 'pull_request_template.md'), '## Lowercase Template\n', 'utf8')
    expect(await loadRepoPrTemplate(dir)).toBe('## Lowercase Template\n')

    await writeFile(join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Uppercase Template\n', 'utf8')
    expect(await loadRepoPrTemplate(dir)).toBe('## Uppercase Template\n')

    const linkDir = await createTempDir()
    await mkdir(join(linkDir, '.github'), { recursive: true })
    await writeFile(join(linkDir, 'secret.md'), '## Secret\n', 'utf8')
    await symlink(join(linkDir, 'secret.md'), join(linkDir, '.github', 'PULL_REQUEST_TEMPLATE.md'))
    expect(await loadRepoPrTemplate(linkDir)).toBeNull()
  })

  it('reads template strictly from baseRef so untrusted PR branches cannot tamper with it', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await mkdir(join(dir, '.github'), { recursive: true })
    await writeFile(join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Base Summary\n', 'utf8')
    await git(dir, ['add', '.github/PULL_REQUEST_TEMPLATE.md'])
    await git(dir, ['commit', '-m', 'chore: add base PR template'])

    await git(dir, ['checkout', '-b', 'pr/untrusted'])
    await writeFile(join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'), '## Tampered PR Template\n', 'utf8')
    await git(dir, ['add', '.github/PULL_REQUEST_TEMPLATE.md'])
    await git(dir, ['commit', '-m', 'chore: tamper template'])

    expect(await loadRepoPrTemplate(dir, 'main')).toBe('## Base Summary\n')
    expect(await loadRepoPrTemplate(dir, '--bad-ref')).toBeNull()
    expect(await loadRepoPrTemplate(dir, 'missing-branch')).toBeNull()
  })

  it('ignores symlinks committed in baseRef and falls back cleanly', async () => {
    const dir = await createTempDir()
    await git(dir, ['init', '-b', 'main'])
    await mkdir(join(dir, '.github'), { recursive: true })
    await mkdir(join(dir, 'docs'), { recursive: true })
    await writeFile(join(dir, 'target.md'), '## Symlink Target\n', 'utf8')
    await symlink('../target.md', join(dir, '.github', 'PULL_REQUEST_TEMPLATE.md'))
    await writeFile(join(dir, 'docs', 'PULL_REQUEST_TEMPLATE.md'), '## Safe Docs Fallback\n', 'utf8')
    await git(dir, ['add', 'target.md', '.github/PULL_REQUEST_TEMPLATE.md', 'docs/PULL_REQUEST_TEMPLATE.md'])
    await git(dir, ['commit', '-m', 'chore: add symlink and fallback'])

    expect(await loadRepoPrTemplate(dir, 'main')).toBe('## Safe Docs Fallback\n')
  })
})

describe('isPrConformanceAuthorAllowed', () => {
  it('gates auto-update by boolean config, explicit authors list, and normalized logins', () => {
    expect(isPrConformanceAuthorAllowed('harlan-zw', 'harlan-zw', undefined)).toBe(false)
    expect(isPrConformanceAuthorAllowed('harlan-zw', 'harlan-zw', false)).toBe(false)
    expect(isPrConformanceAuthorAllowed('', 'harlan-zw', true)).toBe(false)
    expect(isPrConformanceAuthorAllowed(undefined, 'harlan-zw', true)).toBe(false)

    expect(isPrConformanceAuthorAllowed('@Harlan-ZW', 'harlan-zw', true)).toBe(true)
    expect(isPrConformanceAuthorAllowed('external-user', 'harlan-zw', true)).toBe(false)

    expect(isPrConformanceAuthorAllowed('harlan-zw', 'harlan-zw', {})).toBe(true)
    expect(isPrConformanceAuthorAllowed('harlan-zw', 'harlan-zw', { authors: [] })).toBe(true)
    expect(isPrConformanceAuthorAllowed('bot-user', 'harlan-zw', { authors: ['@Bot-User', 'harlan-zw'] })).toBe(true)
    expect(isPrConformanceAuthorAllowed('other-user', 'harlan-zw', { authors: ['bot-user'] })).toBe(false)
  })
})

describe('formatPrConformancePromptInstructions', () => {
  it('formats actionable update_pr instructions preserving author context and disclosure rule', () => {
    const check = checkPrConformance({
      title: 'Broken title.',
      body: 'Short note with Resolves #99 and screenshot https://example.com/shot.png',
    })

    const instructions = formatPrConformancePromptInstructions({
      prNumber: 77,
      title: 'Broken title.',
      body: 'Short note with Resolves #99 and screenshot https://example.com/shot.png',
      violations: check.violations,
      template: check.effectiveTemplate,
    })

    expect(instructions).toContain('"type":"update_pr","prNumber":77')
    expect(instructions).toContain('post_review')
    expect(instructions).toContain('[title:title_format]')
    expect(instructions).toContain('[title:title_trailing_period]')
    expect(instructions).toContain('[body:body_missing_heading]')
    expect(instructions).toContain('Resolves #N')
    expect(instructions).toContain('Verification, Testing, Test Plan, or QA')
    expect(instructions).toContain(PR_CONFORMANCE_DISCLOSURE)
    expect(instructions).toContain('Broken title.')
    expect(instructions).toContain('https://example.com/shot.png')
  })
})

describe('org template, bot conformance, and propose_patch instructions', () => {
  const ORG_TEMPLATE = [
    '<!-- DO NOT IGNORE THE TEMPLATE! -->',
    '',
    '### 🔗 Linked issue',
    '',
    '<!-- e.g. "Resolves #123", or delete this section if there is no issue -->',
    '',
    '### ❓ Type of change',
    '',
    '- [ ] 📖 Documentation',
    '- [ ] 🐞 Bug fix',
    '- [ ] 👌 Enhancement',
    '- [ ] ✨ New feature',
    '- [ ] 🧹 Chore',
    '- [ ] ⚠️ Breaking change',
    '',
    '### 📚 Description',
    '',
    '<!-- Why this is needed, then 1 to 2 sentences on what changed. -->',
    '',
    '> 🤖 AI disclosure: [NAME](URL) modified this description.',
  ].join('\n')

  it('enforces checkboxes on custom templates, allows deleting deletable sections, and rejects [NAME](URL) placeholder', () => {
    const validWithoutIssue = checkPrConformance({
      title: 'perf(d1): index auth sweeps and onboarding drip lookups',
      body: [
        '### ❓ Type of change',
        '',
        '- [x] 👌 Enhancement',
        '',
        '### 📚 Description',
        '',
        'Add two partial indexes for the Search Console auth-health sweep and one index for the admin onboarding drip lookup.',
        '',
        '> 🤖 AI disclosure: [Pulld](https://github.com/harlan-zw/pulld) modified this description.',
      ].join('\n'),
      templateText: ORG_TEMPLATE,
    })
    expect(validWithoutIssue.conforms).toBe(true)
    expect(validWithoutIssue.violations).toEqual([])

    const uncheckedAndPlaceholder = checkPrConformance({
      title: 'perf(d1): index auth sweeps and onboarding drip lookups',
      body: [
        '### ❓ Type of change',
        '',
        '- [ ] 👌 Enhancement',
        '',
        '### 📚 Description',
        '',
        'Add two partial indexes for the Search Console auth-health sweep.',
        '',
        '> 🤖 AI disclosure: [NAME](URL) modified this description.',
      ].join('\n'),
      templateText: ORG_TEMPLATE,
    })
    expect(uncheckedAndPlaceholder.conforms).toBe(false)
    expect(uncheckedAndPlaceholder.violations.map(v => v.code)).toEqual([
      'body_unchecked_type',
      'body_placeholder_disclosure',
    ])

    const freeformBody = checkPrConformance({
      title: 'perf(d1): index auth sweeps and onboarding drip lookups',
      body: 'Add two partial indexes for the Search Console auth-health sweep.\n\nAll 15 tests passed locally.',
      templateText: ORG_TEMPLATE,
    })
    expect(freeformBody.conforms).toBe(false)
    expect(freeformBody.violations.map(v => v.code)).toContain('body_missing_heading')
    expect(freeformBody.violations.map(v => v.code)).toContain('body_unchecked_type')
  })

  it('allows the configured bot login under prConformance: true while preserving explicit author allowlists', () => {
    expect(isPrConformanceAuthorAllowed('harlan-github-agent[bot]', 'harlan-zw', true, 'harlan-github-agent[bot]')).toBe(true)
    expect(isPrConformanceAuthorAllowed('harlan-github-agent[bot]', 'harlan-zw', {}, 'harlan-github-agent[bot]')).toBe(true)
    expect(isPrConformanceAuthorAllowed('external-user', 'harlan-zw', true, 'harlan-github-agent[bot]')).toBe(false)
    expect(isPrConformanceAuthorAllowed('harlan-github-agent[bot]', 'harlan-zw', { authors: ['harlan-zw'] }, 'harlan-github-agent[bot]')).toBe(false)

    expect(resolvePrConformanceAuthors('harlan-zw', true, 'harlan-github-agent[bot]')).toEqual([
      'harlan-zw',
      'harlan-github-agent[bot]',
    ])
    // Non-bot logins discovered via PAT /user lookups are never added implicitly.
    expect(resolvePrConformanceAuthors('harlan-zw', true, 'ci-pat-human')).toEqual(['harlan-zw'])
    expect(isPrConformanceAuthorAllowed('ci-pat-human', 'harlan-zw', true, 'ci-pat-human')).toBe(false)
    expect(resolvePrConformanceAuthors('harlan-zw', { authors: ['alice'] }, 'harlan-github-agent[bot]')).toEqual([
      'alice',
    ])
    expect(resolvePrConformanceAuthors('harlan-zw', false, 'harlan-github-agent[bot]')).toEqual([])
  })

  it('formats propose_patch PR prompt instructions and disclosure with optional policy URL', () => {
    const disclosure = formatPrPatchDisclosure({
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
    })
    expect(disclosure).toBe(
      '> 🤖 AI disclosure: [Pulld](https://github.com/harlan-zw/pulld) modified this description. [AI policy](https://harlanzw.com/blog/ai-in-open-source).',
    )
    expect(formatPrPatchDisclosure({ policyUrl: 'https://user:secret@harlanzw.com/policy' })).toBe(
      '> 🤖 AI disclosure: [Pulld](https://github.com/harlan-zw/pulld) modified this description.',
    )
    expect(formatPrPatchDisclosure({ policyUrl: 'http://harlanzw.com/policy' })).toBe(
      '> 🤖 AI disclosure: [Pulld](https://github.com/harlan-zw/pulld) modified this description.',
    )

    const instructions = formatPrPatchPromptInstructions({
      template: ORG_TEMPLATE,
      policyUrl: 'https://harlanzw.com/blog/ai-in-open-source',
      issueNumber: 42,
    })
    expect(instructions).toContain('Pull Request Description Rules')
    expect(instructions).toContain('Conventional Commits')
    expect(instructions).toContain('Closes #42')
    expect(instructions).toContain('Verification, Testing, Test Plan, or QA')
    expect(instructions).toContain('git apply --check')
    expect(instructions).toContain(disclosure)
    expect(instructions).toContain('### ❓ Type of change')
  })

  it('fetches org community profile PR template and rejects off-origin or non-contents URLs', async () => {
    const encoded = Buffer.from(ORG_TEMPLATE, 'utf8').toString('base64')
    const template = await fetchCommunityProfilePrTemplate({
      owner: 'harlan-zw',
      repo: 'requestindexing.com',
      apiBaseUrl: 'https://api.github.com',
      request: async (path) => {
        if (path === '/repos/harlan-zw/requestindexing.com/community/profile') {
          return {
            ok: true,
            data: {
              files: {
                pull_request_template: {
                  url: 'https://api.github.com/repos/harlan-zw/.github/contents/.github/PULL_REQUEST_TEMPLATE.md',
                },
              },
            },
          }
        }
        if (path === '/repos/harlan-zw/.github/contents/.github/PULL_REQUEST_TEMPLATE.md') {
          return {
            ok: true,
            data: {
              encoding: 'base64',
              content: encoded,
            },
          }
        }
        return { ok: false }
      },
    })
    expect(template).toBe(ORG_TEMPLATE)

    const rejected = await fetchCommunityProfilePrTemplate({
      owner: 'harlan-zw',
      repo: 'requestindexing.com',
      apiBaseUrl: 'https://api.github.com',
      request: async (path) => {
        if (path === '/repos/harlan-zw/requestindexing.com/community/profile') {
          return {
            ok: true,
            data: {
              files: {
                pull_request_template: {
                  url: 'https://evil.example.com/repos/harlan-zw/.github/contents/.github/PULL_REQUEST_TEMPLATE.md',
                },
              },
            },
          }
        }
        throw new Error('Should not fetch untrusted origin')
      },
    })
    expect(rejected).toBeNull()
  })

  it('honors configurable prConformance options (conventionalTitle, forbidVerificationSection, custom template path)', async () => {
    const relaxed = checkPrConformance({
      title: 'Update billing copy.',
      body: [
        '### 🔗 Linked issue',
        '',
        'None',
        '',
        '### ❓ Type of change',
        '',
        '- [x] 👌 Enhancement',
        '',
        '### 📚 Description',
        '',
        'Updates invoice wording for annual plans.',
        '',
        '### Testing',
        '',
        'Verified checkout preview.',
      ].join('\n'),
      conventionalTitle: false,
      forbidVerificationSection: false,
    })
    expect(relaxed.conforms).toBe(true)

    const templateWithTesting = [
      '## Summary',
      '',
      '## Testing',
      '',
      '<!-- describe tests -->',
    ].join('\n')
    const withoutTesting = checkPrConformance({
      title: 'fix: omit verification heading when forbidden',
      body: '## Summary\n\nFixes stale cache invalidation.',
      templateText: templateWithTesting,
    })
    expect(withoutTesting.conforms).toBe(true)
    expect(withoutTesting.requiredHeadings).toEqual(['Summary'])

    const dir = await createTempDir()
    await mkdir(join(dir, 'docs'), { recursive: true })
    await writeFile(join(dir, 'docs', 'CUSTOM_PR.md'), '## Custom Summary\n', 'utf8')
    expect(await loadRepoPrTemplate(dir, undefined, 'docs/CUSTOM_PR.md')).toBe('## Custom Summary\n')
    expect(await loadRepoPrTemplate(dir, undefined, '../escape.md')).toBeNull()
  })
})
