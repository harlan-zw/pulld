/**
 * Every file and folder name that tells a coding agent what to do.
 *
 * The snapshot, the sandbox and the protected paths all use these lists, so they always agree.
 * Names are lowercase, because some file systems ignore case. A name counts in every folder.
 */

/** Folders with instructions for an agent. */
const AGENT_FOLDERS = ['.agents', '.agent', '_agents', '_agent'] as const

/** An agent loads these as project instructions. A pull request review takes them from the base commit. */
export const AGENT_INSTRUCTION_NAMES: ReadonlySet<string> = new Set([
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
  'gemini.md',
  ...AGENT_FOLDERS,
])

/** OpenCode 1 reads this file, but only in the root folder. Elsewhere it is an ordinary name. */
export const ROOT_INSTRUCTION_NAME = 'context.md'

/** Inside an agent folder, these start a program. A run never takes them from a repository. */
const AGENT_PROGRAM_NAMES: ReadonlySet<string> = new Set(['hooks.json', 'mcp.json', 'mcp_config.json', 'plugin.json', 'plugins', 'plugins.json'])

/** Settings of one agent program. A run never takes these from a repository. */
export const AGENT_SETTINGS_FOLDERS = ['.claude', '.codex', '.gemini', '.opencode'] as const
export const AGENT_SETTINGS_FILES = ['.mcp.json', 'opencode.json', 'opencode.jsonc'] as const

/** Instructions for tools that Pulldemon does not start. */
const OTHER_TOOL_NAMES = ['.cursor', '.cursorrules', '.windsurf', '.windsurfrules', '.clinerules'] as const

const AGENT_FILE_NAMES: ReadonlySet<string> = new Set([
  ...AGENT_INSTRUCTION_NAMES,
  ...AGENT_SETTINGS_FOLDERS,
  ...AGENT_SETTINGS_FILES,
  ...OTHER_TOOL_NAMES,
])

/** True when a coding tool would read this path as instructions or settings. Expects forward slashes. */
export function isAgentFile(relativePath: string): boolean {
  const path = relativePath.toLowerCase()
  return path === ROOT_INSTRUCTION_NAME || path.split('/').some(segment => AGENT_FILE_NAMES.has(segment))
}

/** True for a file or folder that would start a program when an agent opens the project. Expects forward slashes. */
export function isAgentProgram(relativePath: string): boolean {
  const segments = relativePath.toLowerCase().split('/')
  const folder = segments.findIndex(segment => (AGENT_FOLDERS as readonly string[]).includes(segment))
  return folder !== -1 && segments.slice(folder + 1).some(segment => AGENT_PROGRAM_NAMES.has(segment))
}
