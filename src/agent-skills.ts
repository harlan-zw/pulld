import { Buffer } from 'node:buffer'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { parse as parseYaml } from 'yaml'

export interface ProjectedRuleFile {
  name: string
  content: string
}

export interface ProjectedSkill {
  name: string
  description: string
  path: string
}

export interface OperatorSandboxContext {
  rules: ProjectedRuleFile[]
  skills: ProjectedSkill[]
}

const MAX_OPERATOR_RULES_BYTES = 16 * 1024
const MAX_OPERATOR_SKILLS = 50
const MAX_SKILL_FILE_BYTES = 64 * 1024
const MAX_SKILL_DESCRIPTION_CHARS = 240
const MAX_SKILL_NAME_CHARS = 80
const RULE_FILE_EXTENSION_PATTERN = /\.(?:md|markdown|txt)$/i

function cleanSingleLine(value: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars)
    return cleaned
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string, description: string } {
  const normalized = raw.replaceAll('\r\n', '\n')
  let name = fallbackName
  let description = ''
  let body = normalized

  if (normalized.startsWith('---\n')) {
    const closeIdx = normalized.indexOf('\n---', 4)
    if (closeIdx !== -1) {
      const yamlBlock = normalized.slice(4, closeIdx)
      body = normalized.slice(closeIdx + 4)
      try {
        const parsed = parseYaml(yamlBlock) as unknown
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>
          if (typeof record.name === 'string' && record.name.trim().length > 0)
            name = record.name.trim()
          if (typeof record.description === 'string' && record.description.trim().length > 0)
            description = record.description.trim()
        }
      }
      catch {
        // Malformed frontmatter falls back to directory name and first prose line.
      }
    }
  }

  if (!description) {
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim()
      if (!line || line.startsWith('#') || line.startsWith('---'))
        continue
      description = line
      break
    }
  }

  return {
    name: cleanSingleLine(name || fallbackName, MAX_SKILL_NAME_CHARS),
    description: cleanSingleLine(description || 'Operator skill instructions.', MAX_SKILL_DESCRIPTION_CHARS),
  }
}

async function readProjectedRules(rulesRoot: string): Promise<ProjectedRuleFile[]> {
  const rootInfo = await lstat(rulesRoot).catch(() => null)
  if (!rootInfo || !rootInfo.isDirectory())
    return []

  const candidates: Array<{ rel: string, fullPath: string }> = []
  const scan = async (dir: string, prefix: string, depth: number): Promise<void> => {
    const entries = await readdir(dir).catch(() => [])
    for (const entryName of entries.sort()) {
      const fullPath = join(dir, entryName)
      const info = await lstat(fullPath).catch(() => null)
      if (!info || info.isSymbolicLink())
        continue
      const rel = prefix ? `${prefix}/${entryName}` : entryName
      if (info.isFile() && RULE_FILE_EXTENSION_PATTERN.test(entryName)) {
        candidates.push({ rel, fullPath })
      }
      else if (info.isDirectory() && depth < 2) {
        await scan(fullPath, rel, depth + 1)
      }
    }
  }
  await scan(rulesRoot, '', 1)

  const rules: ProjectedRuleFile[] = []
  let totalBytes = 0
  for (const candidate of candidates) {
    if (totalBytes >= MAX_OPERATOR_RULES_BYTES)
      break
    const info = await lstat(candidate.fullPath).catch(() => null)
    if (!info || !info.isFile())
      continue
    const raw = await readFile(candidate.fullPath, 'utf8').catch(() => null)
    if (!raw || raw.trim().length === 0)
      continue
    const remaining = MAX_OPERATOR_RULES_BYTES - totalBytes
    const trimmed = raw.trim()
    const clipped = Buffer.byteLength(trimmed, 'utf8') > remaining
      ? Buffer.from(trimmed, 'utf8').subarray(0, remaining).toString('utf8').trimEnd()
      : trimmed
    if (!clipped)
      continue
    totalBytes += Buffer.byteLength(clipped, 'utf8')
    rules.push({ name: candidate.rel, content: clipped })
  }

  return rules
}

async function discoverProjectedSkills(skillsRoot: string, displaySkillsRoot?: string): Promise<ProjectedSkill[]> {
  const rootInfo = await lstat(skillsRoot).catch(() => null)
  if (!rootInfo || !rootInfo.isDirectory())
    return []

  const skillFiles: Array<{ dirName: string, filePath: string }> = []

  const inspectDir = async (dir: string, depth: number): Promise<void> => {
    const entries = await readdir(dir).catch(() => [])
    for (const entryName of entries.sort()) {
      const fullPath = join(dir, entryName)
      const info = await lstat(fullPath).catch(() => null)
      if (!info || info.isSymbolicLink() || !info.isDirectory())
        continue
      const skillFile = join(fullPath, 'SKILL.md')
      const skillInfo = await lstat(skillFile).catch(() => null)
      if (skillInfo && skillInfo.isFile() && skillInfo.size <= MAX_SKILL_FILE_BYTES) {
        skillFiles.push({ dirName: entryName, filePath: skillFile })
        continue
      }
      if (depth < 2)
        await inspectDir(fullPath, depth + 1)
    }
  }

  // Also support a single skill projected directly with SKILL.md at root if present.
  const rootSkillFile = join(skillsRoot, 'SKILL.md')
  const rootSkillInfo = await lstat(rootSkillFile).catch(() => null)
  if (rootSkillInfo && rootSkillInfo.isFile() && rootSkillInfo.size <= MAX_SKILL_FILE_BYTES)
    skillFiles.push({ dirName: basename(skillsRoot), filePath: rootSkillFile })

  await inspectDir(skillsRoot, 1)

  const normalizedDisplaySkillsRoot = displaySkillsRoot?.trim().replace(/\/+$/, '') || undefined
  const skills: ProjectedSkill[] = []
  const seenPaths = new Set<string>()
  for (const item of skillFiles) {
    if (skills.length >= MAX_OPERATOR_SKILLS)
      break
    if (seenPaths.has(item.filePath))
      continue
    seenPaths.add(item.filePath)
    const raw = await readFile(item.filePath, 'utf8').catch(() => null)
    if (!raw || raw.trim().length === 0)
      continue
    const parsed = parseSkillFrontmatter(raw, item.dirName)
    let displayPath = item.filePath
    if (normalizedDisplaySkillsRoot) {
      const relPosix = relative(skillsRoot, item.filePath).replace(/\\/g, '/')
      displayPath = `${normalizedDisplaySkillsRoot}/${relPosix}`
    }
    skills.push({
      name: parsed.name,
      description: parsed.description,
      path: displayPath,
    })
  }

  skills.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  return skills
}

/** Loads projected operator global rules and Agent Skills metadata from `agentConfigDir`. */
export async function loadOperatorSandboxContext(
  agentConfigDir: string,
  displayRoot?: string,
): Promise<OperatorSandboxContext> {
  const normalizedDisplayRoot = displayRoot?.trim().replace(/\/+$/, '') || undefined
  const displaySkillsRoot = normalizedDisplayRoot ? `${normalizedDisplayRoot}/skills` : undefined
  const [rules, skills] = await Promise.all([
    readProjectedRules(join(agentConfigDir, 'rules')),
    discoverProjectedSkills(join(agentConfigDir, 'skills'), displaySkillsRoot),
  ])
  return { rules, skills }
}

/** Renders compact operator rule and skill instructions for `buildDriverSystemPrompt(..., extraRules)`. */
export function formatOperatorContextPrompt(ctx: OperatorSandboxContext): string {
  const sections: string[] = []

  if (ctx.rules.length > 0) {
    sections.push('## Operator Rules')
    for (const rule of ctx.rules) {
      sections.push(`### ${rule.name}`, rule.content)
    }
  }

  if (ctx.skills.length > 0) {
    sections.push(
      '## Operator Skills',
      'Read a matching skill file below before authoring its target output (such as a pull request description, review, or docs change).',
      'Apply loaded skills for writing, templates, voice, and domain checks; Pulld owns git branching, commits, pushing, and GitHub writes through `pulld-proposals`, so never run `git commit`, `git push`, or `gh pr create`.',
      ...ctx.skills.map(skill => `- \`${skill.name}\` (\`${skill.path}\`): ${skill.description}`),
    )
  }

  return sections.join('\n\n')
}
