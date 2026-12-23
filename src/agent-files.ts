/**
 * Every file and folder name that tells a coding agent what to do, or that can start a program for it.
 *
 * The snapshot, the sandbox, the local review and the protected paths all use this file, so they always agree.
 * Paths use forward slashes and start at the root of the project.
 */

/**
 * The form in which two names are the same file for some file system. It ignores case, letters such as "ſ",
 * and characters that nobody can see.
 */
export function comparableName(name: string): string {
  return name.normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase().toUpperCase().toLowerCase()
}

const segmentsOf = (path: string) => path.split('/').map(comparableName)

const INSTRUCTION_FILES: ReadonlySet<string> = new Set(['agents.md', 'agents.override.md', 'claude.md', 'claude.local.md', 'gemini.md'])
/** Folders with instructions. The second pair counts only in the root, because `_agents` is an ordinary name in a web app. */
const AGENT_FOLDERS: ReadonlySet<string> = new Set(['.agents', '.agent'])
const ROOT_AGENT_FOLDERS: ReadonlySet<string> = new Set(['_agents', '_agent'])
/** OpenCode 1 reads this file, but only in the root folder. */
const ROOT_INSTRUCTION_FILE = 'context.md'

/** Settings of one agent program. No run takes these from a repository. */
export const AGENT_SETTINGS_FOLDERS: ReadonlySet<string> = new Set(['.claude', '.codex', '.gemini', '.opencode'])
export const AGENT_SETTINGS_FILES: ReadonlySet<string> = new Set(['.mcp.json', 'opencode.json', 'opencode.jsonc'])

/** Other version control tools. Their settings can name a program, and an agent can call the tool. */
export const VERSION_CONTROL_FOLDERS: ReadonlySet<string> = new Set(['.hg', '.svn', '.bzr', '.jj', '.sl'])

/** Instructions for tools that Pulldemon does not start. */
const OTHER_TOOL_NAMES: ReadonlySet<string> = new Set(['.cursor', '.cursorrules', '.windsurf', '.windsurfrules', '.clinerules'])

function isAgentFolder(segments: readonly string[], index: number): boolean {
  return AGENT_FOLDERS.has(segments[index]!) || (index === 0 && ROOT_AGENT_FOLDERS.has(segments[0]!))
}

/** Settings that no run takes from a repository. Expects one name, not a path. */
export function isAgentSettingsName(name: string): boolean {
  const plain = comparableName(name)
  return AGENT_SETTINGS_FOLDERS.has(plain) || AGENT_SETTINGS_FILES.has(plain) || VERSION_CONTROL_FOLDERS.has(plain)
}

/** Finds the project instructions in a path. Returns the folder that they speak for, or undefined for any other file. */
export function findInstructionOwner(path: string): string | undefined {
  const segments = segmentsOf(path)
  if (segments.length === 1 && segments[0] === ROOT_INSTRUCTION_FILE)
    return ''
  const index = segments.findIndex((segment, at) => INSTRUCTION_FILES.has(segment) || isAgentFolder(segments, at))
  return index === -1 ? undefined : path.split('/').slice(0, index).join('/')
}

/**
 * True for a file in an agent folder that is more than text: hooks, plugins, servers, and lists that point to them.
 * Agents add new kinds of these files, so this names what stays. Markdown stays, and so do the own files of a skill.
 */
export function isAgentProgram(path: string): boolean {
  const segments = segmentsOf(path)
  return segments.some((_, index) => {
    if (!isAgentFolder(segments, index))
      return false
    const inside = segments.slice(index + 1)
    const belongsToSkill = inside[0] === 'skills' && inside.length > 2
    return !belongsToSkill && !inside.at(-1)?.endsWith('.md')
  })
}

/** True when a coding tool would read this path as instructions or settings. */
export function isAgentFile(path: string): boolean {
  return findInstructionOwner(path) !== undefined
    || path.split('/').some(name => isAgentSettingsName(name) || OTHER_TOOL_NAMES.has(comparableName(name)))
}

/**
 * Turns `@[style](docs/style.md)` into an ordinary link. An agent would load that file as an instruction by itself,
 * and a pull request can change it. The agent can still open the file as part of the project.
 */
export function withoutInstructionImports(text: string): string {
  return text.replace(/@+\[/g, '[')
}
