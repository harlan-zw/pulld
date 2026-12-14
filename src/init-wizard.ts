import type { ConcreteAgentBackend, DaemonDriverStatus } from './protocol.ts'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'

export type ProfileMode = 'review-only' | 'laptop' | 'server'
export type LocalSkillSource = 'claude' | 'agents' | 'codex'

export interface DiscoveredLocalSkill {
  name: string
  description: string
  dirPath: string
  skillFilePath: string
  source: LocalSkillSource
  hostOnly: boolean
}

export interface LocalSkillDiscoveryResult {
  all: DiscoveredLocalSkill[]
  craftSuggestions: DiscoveredLocalSkill[]
  excludedHostOnly: DiscoveredLocalSkill[]
}

/**
 * Host-orchestration skills that operate on the user's workstation, mail, browser,
 * or git remotes and must NEVER be suggested for sandboxed repo jobs.
 */
export const HOST_ONLY_SKILL_NAMES: ReadonlySet<string> = new Set([
  'pr',
  'hogwild',
  'take-ownership',
  'email-triage',
  'browser',
  'harlan-github-agent',
])

const LOCAL_SKILL_ROOTS: ReadonlyArray<{ source: LocalSkillSource, relativeDir: string }> = [
  { source: 'claude', relativeDir: join('.claude', 'skills') },
  { source: 'agents', relativeDir: join('.agents', 'skills') },
  { source: 'codex', relativeDir: join('.codex', 'skills') },
]

const MAX_DISCOVERED_SKILLS = 100
const MAX_SKILL_FILE_BYTES = 64 * 1024
const MAX_SKILL_NAME_CHARS = 80
const MAX_SKILL_DESCRIPTION_CHARS = 240

function cleanSingleLine(value: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxChars)
    return cleaned
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}...`
}

function isWithinRoot(realTarget: string, realRoot: string): boolean {
  if (realTarget === realRoot)
    return true
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`
  return realTarget.startsWith(prefix)
}

function parseSkillMetadata(raw: string, fallbackName: string): { name: string, description: string } {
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
    description: cleanSingleLine(description || 'Local Agent Skill.', MAX_SKILL_DESCRIPTION_CHARS),
  }
}

export function isHostOnlySkill(nameOrDir: string): boolean {
  return HOST_ONLY_SKILL_NAMES.has(nameOrDir.trim().toLowerCase())
}

/**
 * Scans `~/.claude/skills`, `~/.agents/skills`, and `~/.codex/skills` (depth 1 to 2)
 * for real `SKILL.md` files, resolving symlinks strictly within `homeDir`.
 * Flags host-orchestration skills as `hostOnly: true` and excludes them from `craftSuggestions`.
 */
export async function discoverLocalSkills(homeDir: string): Promise<LocalSkillDiscoveryResult> {
  const realHome = await realpath(homeDir).catch(() => resolve(homeDir))
  const discovered: DiscoveredLocalSkill[] = []
  const seenRealFiles = new Set<string>()
  const visitedRealDirs = new Set<string>()

  const inspectSkillCandidate = async (
    dirPath: string,
    source: LocalSkillSource,
    depth: number,
  ): Promise<void> => {
    if (discovered.length >= MAX_DISCOVERED_SKILLS)
      return

    const realDir = await realpath(dirPath).catch(() => null)
    if (!realDir || !isWithinRoot(realDir, realHome))
      return
    const dirStat = await stat(realDir).catch(() => null)
    if (!dirStat || !dirStat.isDirectory())
      return

    const dirVisitKey = `${source}:${realDir}`
    if (visitedRealDirs.has(dirVisitKey))
      return
    visitedRealDirs.add(dirVisitKey)

    const entries = await readdir(realDir).catch(() => [])
    for (const entryName of entries.sort()) {
      if (discovered.length >= MAX_DISCOVERED_SKILLS)
        break
      const childPath = join(dirPath, entryName)
      const realChild = await realpath(childPath).catch(() => null)
      if (!realChild || !isWithinRoot(realChild, realHome))
        continue
      const childStat = await stat(realChild).catch(() => null)
      if (!childStat || !childStat.isDirectory())
        continue

      const skillFileCandidate = join(childPath, 'SKILL.md')
      const realSkillFile = await realpath(skillFileCandidate).catch(() => null)
      if (realSkillFile && isWithinRoot(realSkillFile, realHome)) {
        const fileStat = await stat(realSkillFile).catch(() => null)
        if (fileStat && fileStat.isFile() && fileStat.size > 0 && fileStat.size <= MAX_SKILL_FILE_BYTES) {
          if (!seenRealFiles.has(realSkillFile)) {
            const raw = await readFile(realSkillFile, 'utf8').catch(() => null)
            if (raw && raw.trim().length > 0) {
              seenRealFiles.add(realSkillFile)
              const parsed = parseSkillMetadata(raw, entryName)
              const hostOnly = isHostOnlySkill(entryName) || isHostOnlySkill(parsed.name)
              discovered.push({
                name: parsed.name,
                description: parsed.description,
                dirPath: dirname(realSkillFile),
                skillFilePath: realSkillFile,
                source,
                hostOnly,
              })
            }
          }
          continue
        }
      }

      if (depth < 2)
        await inspectSkillCandidate(childPath, source, depth + 1)
    }
  }

  for (const root of LOCAL_SKILL_ROOTS) {
    const rootPath = join(homeDir, root.relativeDir)
    await inspectSkillCandidate(rootPath, root.source, 1)
  }

  discovered.sort((a, b) => a.name.localeCompare(b.name) || a.dirPath.localeCompare(b.dirPath))

  return {
    all: discovered,
    craftSuggestions: discovered.filter(skill => !skill.hostOnly),
    excludedHostOnly: discovered.filter(skill => skill.hostOnly),
  }
}

export interface GuidedProfileOptions {
  mode?: ProfileMode
  relayUrl?: string
  statuses?: readonly DaemonDriverStatus[]
  driverOrder?: readonly ConcreteAgentBackend[]
  /** Explicitly opted-in craft skill directory paths. Defaults to `[]`. */
  includeSkills?: readonly string[]
}

function formatYamlScalar(value: string): string {
  // Quote strings containing YAML special characters or whitespace safely via JSON stringification.
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, '').trim()
  if (/^[\w./@:+-]+$/.test(cleaned) && !['true', 'false', 'null', 'yes', 'no', 'on', 'off'].includes(cleaned.toLowerCase()))
    return cleaned
  return JSON.stringify(cleaned)
}

function renderYamlStringList(items: readonly string[], indent: string): string[] {
  if (items.length === 0)
    return []
  return items.map(item => `${indent}- ${formatYamlScalar(item)}`)
}

/**
 * Generates `~/.config/pulld/profile.yaml` for review-only, laptop, or server mode.
 * Always defaults `skills: []` unless explicitly opted-in craft skills are supplied.
 */
export function buildGuidedProfileYaml(options: GuidedProfileOptions = {}): string {
  const mode: ProfileMode = options.mode === 'server'
    ? 'server'
    : options.mode === 'review-only'
      ? 'review-only'
      : 'laptop'
  const readyFromStatuses = (options.statuses ?? []).filter(d => d.ready).map(d => d.kind)
  const resolvedOrder: readonly ConcreteAgentBackend[] = options.driverOrder && options.driverOrder.length > 0
    ? options.driverOrder
    : readyFromStatuses.length > 0
      ? readyFromStatuses
      : ['claude', 'codex', 'opencode']

  // Defense in depth: filter out any host-only skill even if passed explicitly.
  const optedInSkills: string[] = []
  for (const rawSkill of options.includeSkills ?? []) {
    const trimmed = rawSkill.trim()
    if (!trimmed)
      continue
    if (isHostOnlySkill(basename(trimmed)))
      continue
    if (!optedInSkills.includes(trimmed))
      optedInSkills.push(trimmed)
  }

  const reviewMaxConcurrency = mode === 'server' ? 3 : 2
  const patchPaused = mode === 'review-only'
  const patchMaxConcurrency = mode === 'server' ? 2 : 1
  const patchMaxJobsPerDay = mode === 'review-only' ? 0 : mode === 'server' ? 10 : 4
  const concurrency = reviewMaxConcurrency
  const machineMode: 'laptop' | 'server' = mode === 'server' ? 'server' : 'laptop'

  const lines: string[] = [
    '# Pulld Daemon Profile (~/.config/pulld/profile.yaml)',
    '# Host-curated rules, skills, lanes, and trusted repository MCP allowlists.',
    `mode: ${machineMode}`,
  ]

  const trimmedRelay = options.relayUrl?.trim().replace(/\/+$/, '')
  if (trimmedRelay)
    lines.push(`relayUrl: ${formatYamlScalar(trimmedRelay)}`)

  if (mode === 'review-only') {
    lines.push(
      'allowedLanes:',
      '  - review',
    )
  }

  lines.push(
    'defaultAgent: auto',
    `concurrency: ${concurrency}`,
    'driverOrder:',
    ...resolvedOrder.map(driver => `  - ${driver}`),
    '',
    'globalRules: []',
    'skills: []',
    'protectedPaths: []',
    'privateDetails: []',
    '',
    'lanes:',
    '  review:',
    `    maxConcurrency: ${reviewMaxConcurrency}`,
    '    allowMcps: false',
    '    skills: []',
    '  patch:',
    ...(patchPaused ? ['    paused: true'] : []),
    `    maxConcurrency: ${patchMaxConcurrency}`,
    `    maxJobsPerDay: ${patchMaxJobsPerDay}`,
    '    minPriorityWhenDegraded: 50',
  )

  if (optedInSkills.length === 0) {
    lines.push('    skills: []')
  }
  else {
    lines.push('    skills:')
    lines.push(...renderYamlStringList(optedInSkills, '      '))
  }

  lines.push(
    '',
    '# Opt-in MCP servers (only projected for trusted jobs, never untrusted fork PRs)',
    'mcps: {}',
    'repoMcps: {}',
    '',
  )

  return lines.join('\n')
}
