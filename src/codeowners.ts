import { normalizeRepoRelativePath } from './profile.ts'

export interface CodeownersRule {
  readonly pattern: string
  readonly owners: readonly string[]
}

const VALID_OWNER_PATTERN = /^(?:@[a-z0-9][a-z0-9-]{0,38}(?:\/[\w.-]+)?|[^\s@]+@[^\s@.]+\.[^\s@.]+(?:\.[^\s@.]+)*)$/i

function splitCodeownersLine(line: string): string[] {
  const tokens: string[] = []
  let current = ''
  let escaping = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (escaping) {
      current += ch
      escaping = false
      continue
    }
    if (ch === '\\') {
      escaping = true
      continue
    }
    if (ch === '#')
      break
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (escaping)
    current += '\\'
  if (current.length > 0)
    tokens.push(current)
  return tokens
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function compileGlobSegment(pattern: string): string {
  let out = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 2
        }
        else {
          out += '.*'
          i += 1
        }
      }
      else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    out += escapeRegexChar(ch)
  }
  return out
}

function matchesCodeownersPattern(rawPattern: string, normalizedPath: string): boolean {
  if (!rawPattern || !normalizedPath)
    return false
  if (rawPattern === '*')
    return true

  const anchored = rawPattern.startsWith('/')
  const dirOnly = rawPattern.endsWith('/')
  const stripped = rawPattern.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!stripped)
    return false

  const hasInternalSlash = stripped.includes('/')
  const body = compileGlobSegment(stripped)

  if (dirOnly) {
    const prefix = anchored || hasInternalSlash ? '^' : '(?:^|/)'
    return new RegExp(`${prefix}${body}/`).test(normalizedPath)
  }

  // A trailing single-star wildcard (e.g. `docs/*`) matches direct children only, not nested subdirectories.
  const lastSegment = stripped.slice(stripped.lastIndexOf('/') + 1)
  const endsWithSingleStar = lastSegment.includes('*') && !lastSegment.includes('**')
  const suffix = endsWithSingleStar ? '$' : '(?:/.*)?$'

  if (anchored || hasInternalSlash)
    return new RegExp(`^${body}${suffix}`).test(normalizedPath)

  return new RegExp(`(?:^|/)${body}${suffix}`).test(normalizedPath)
}

/**
 * Parses a GitHub `CODEOWNERS` file into ordered rules (last matching rule wins).
 * Rules with no owners are preserved so later unowned overrides clear earlier owners,
 * matching GitHub CODEOWNERS semantics.
 */
export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = []
  for (const rawLine of text.replaceAll('\r\n', '\n').split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue
    const tokens = splitCodeownersLine(trimmed)
    if (tokens.length === 0)
      continue
    const pattern = tokens[0]!
    const rawOwners = tokens.slice(1)
    if (rawOwners.length === 0) {
      // Explicit empty owner rule clears prior matches.
      rules.push({ pattern, owners: [] })
      continue
    }
    const owners: string[] = []
    for (const owner of rawOwners) {
      if (VALID_OWNER_PATTERN.test(owner) && !owners.some(existing => existing.toLowerCase() === owner.toLowerCase()))
        owners.push(owner)
    }
    // Skip malformed lines where owner tokens were provided but none were valid handles.
    if (owners.length === 0)
      continue
    rules.push({ pattern, owners })
  }
  return rules
}

/**
 * Resolves the effective CODEOWNERS handles for one repository-relative path (last match wins).
 */
export function matchCodeownersForPath(rules: readonly CodeownersRule[], rawPath: string): string[] {
  const normalized = normalizeRepoRelativePath(rawPath)
  if (!normalized || rules.length === 0)
    return []
  let matched: readonly string[] = []
  for (const rule of rules) {
    if (matchesCodeownersPattern(rule.pattern, normalized))
      matched = rule.owners
  }
  return [...matched]
}

/**
 * Resolves the deduplicated union of CODEOWNERS handles across all changed paths in a pull request.
 */
export function matchCodeownersForPaths(rules: readonly CodeownersRule[], paths: readonly string[]): string[] {
  if (rules.length === 0 || paths.length === 0)
    return []
  const seen = new Set<string>()
  const owners: string[] = []
  for (const path of paths) {
    for (const owner of matchCodeownersForPath(rules, path)) {
      const key = owner.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        owners.push(owner)
      }
    }
  }
  return owners
}
