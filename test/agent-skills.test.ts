import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  formatOperatorContextPrompt,
  loadOperatorSandboxContext,
} from '../src/agent-skills.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pulld-agent-skills-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0)
    await rm(tempDirs.pop()!, { recursive: true, force: true })
})

describe('loadOperatorSandboxContext and formatOperatorContextPrompt', () => {
  it('discovers projected skills at depth 1 and depth 2 and reads projected global rules', async () => {
    const configDir = await makeTempDir()
    const rulesDir = join(configDir, 'rules')
    const directSkillDir = join(configDir, 'skills', 'pull-request-summary')
    const nestedSkillDir = join(configDir, 'skills', 'collection', 'clarity')
    await mkdir(rulesDir, { recursive: true })
    await mkdir(directSkillDir, { recursive: true })
    await mkdir(nestedSkillDir, { recursive: true })

    await writeFile(join(rulesDir, 'style.md'), '# Style\nUse short plain sentences.\n', 'utf8')
    await writeFile(join(directSkillDir, 'SKILL.md'), [
      '---',
      'name: pull-request-summary',
      'description: "Drafts or revises a PR description against the diff and template."',
      '---',
      '',
      '# Pull request summary',
    ].join('\n'), 'utf8')
    await writeFile(join(nestedSkillDir, 'SKILL.md'), [
      '---',
      'name: clarity',
      'description: Reviews and tightens prose for clarity.',
      '---',
      '',
      '# Clarity',
    ].join('\n'), 'utf8')

    const ctx = await loadOperatorSandboxContext(configDir)
    expect(ctx.rules).toHaveLength(1)
    expect(ctx.rules[0]?.content).toContain('Use short plain sentences.')
    expect(ctx.skills.map(s => s.name)).toEqual(['clarity', 'pull-request-summary'])
    expect(ctx.skills.find(s => s.name === 'pull-request-summary')?.description).toBe(
      'Drafts or revises a PR description against the diff and template.',
    )

    const formatted = formatOperatorContextPrompt(ctx)
    expect(formatted).toContain('## Operator Rules')
    expect(formatted).toContain('Use short plain sentences.')
    expect(formatted).toContain('## Operator Skills')
    expect(formatted).toContain('pull-request-summary')
    expect(formatted).toContain(join(directSkillDir, 'SKILL.md'))
    expect(formatted).toContain('pulld-proposals')
  })

  it('returns empty prompt when no rules or skills are projected and caps oversized rules', async () => {
    const emptyDir = await makeTempDir()
    const emptyCtx = await loadOperatorSandboxContext(emptyDir)
    expect(formatOperatorContextPrompt(emptyCtx)).toBe('')

    const bigDir = await makeTempDir()
    await mkdir(join(bigDir, 'rules'), { recursive: true })
    await writeFile(join(bigDir, 'rules', 'huge.md'), 'x'.repeat(25_000), 'utf8')
    const bigCtx = await loadOperatorSandboxContext(bigDir)
    const formatted = formatOperatorContextPrompt(bigCtx)
    expect(formatted.length).toBeLessThan(20_000)
  })
})
