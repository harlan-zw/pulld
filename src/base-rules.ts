import type { JobSpec } from './protocol.ts'
import { readSafeWorkspaceTextFile } from './drivers/workspace-file.ts'
import { resolveAgentTrustTier } from './sandbox.ts'

/** The rule files that a review prompt holds. The first ones win when there is no room for all. */
export const PROMPT_RULE_FILES = ['REVIEW.md', 'AGENTS.md', 'CLAUDE.md', 'VISION.md', 'GLOSSARY.md', 'COPY.md', 'GEMINI.md'] as const
export const MAX_RULE_FILE_CHARS = 4_000
export const MAX_TOTAL_RULE_CHARS = 16_000

/**
 * True when a rule file only names another file, such as `@AGENTS.md`. The workspace has that file as the change left it,
 * so it is not a rule of the base. Only the text decides, because the change fills the workspace.
 */
function namesOnlyAFile(text: string): boolean {
  return /^[^\s:]+\.\w+$/.test(text)
}

/** Reads the rules of the base branch for the prompt of a job that only reads. Without proof that the files come from the base, there are none. */
export async function readBaseRules(job: JobSpec, workspaceDir: string): Promise<string> {
  const comesFromBase = job.metadata?.instructionsFromBase === true || job.metadata?.webhookOrigin === true
  if (!comesFromBase || resolveAgentTrustTier(job) === 'trusted')
    return ''
  const rules = new Map<string, string>()
  let left = MAX_TOTAL_RULE_CHARS
  for (const name of PROMPT_RULE_FILES) {
    const text = (await readSafeWorkspaceTextFile(workspaceDir, name))?.trim().slice(0, Math.min(MAX_RULE_FILE_CHARS, left))
    // Many repositories keep the same text in two files.
    if (!text || rules.has(text) || namesOnlyAFile(text))
      continue
    rules.set(text, name)
    left -= text.length
  }
  if (rules.size === 0)
    return ''
  return [
    '### Repository Rules',
    'These rules come from the base branch, not from the change. Follow them in this job.',
    ...[...rules].map(([text, name]) => `--- ${name} ---\n${text}`),
  ].join('\n')
}
