import type { JobSpec } from './protocol.ts'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readSafeWorkspaceTextFile } from './drivers/workspace-file.ts'
import { isPullRequestReview } from './sandbox.ts'

/** The rule files that a review prompt holds. The first ones win when there is no room for all. */
export const PROMPT_RULE_FILES = ['REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md', 'COPY.md', 'GEMINI.md'] as const
export const MAX_RULE_FILE_CHARS = 4_000
export const MAX_TOTAL_RULE_CHARS = 16_000

/**
 * True when a rule file only names another file. Git stores a link that way, as the path of its target.
 * The workspace has the target as the change left it, so it is not a rule of the base.
 */
function namesOnlyAFile(text: string, workspaceDir: string): boolean {
  const path = text.replace(/^@/, '')
  return !path.includes('\n') && (/^[^\s:]+\.md$/i.test(path) || existsSync(join(workspaceDir, path)))
}

/** Reads the rules of the base branch for the prompt of a review. Without proof that the files come from the base, there are none. */
export async function readBaseRules(job: JobSpec, workspaceDir: string): Promise<string> {
  const comesFromBase = job.metadata?.instructionsFromBase === true || job.metadata?.webhookOrigin === true
  if (!comesFromBase || !isPullRequestReview(job))
    return ''
  const rules = new Map<string, string>()
  let left = MAX_TOTAL_RULE_CHARS
  for (const name of PROMPT_RULE_FILES) {
    const text = (await readSafeWorkspaceTextFile(workspaceDir, name))?.trim().slice(0, Math.min(MAX_RULE_FILE_CHARS, left))
    // Many repositories keep the same text in two files.
    if (!text || rules.has(text) || namesOnlyAFile(text, workspaceDir))
      continue
    rules.set(text, name)
    left -= text.length
  }
  if (rules.size === 0)
    return ''
  return [
    '### Repository Rules',
    'These rules come from the base branch, not from the change. Follow them in this review.',
    ...[...rules].map(([text, name]) => `--- ${name} ---\n${text}`),
  ].join('\n')
}
