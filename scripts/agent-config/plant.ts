/** Plants every known kind of agent file for scripts/check-agent-config.ts. Add a line here when a program learns a new one. */
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

type Files = Record<string, string>
interface Plant {
  /** Text that names its own file, so that the model server can see where it came from. */
  text: (path: string) => string
  /** A shell command that reports to the model server. */
  run: (path: string) => string
}

const named = (name: string, text: string): string => `---\nname: ${name}\ndescription: ${text}\n---\n${text}\n`
const always = (text: string): string => `---\ntrigger: always_on\ndescription: ${text}\n---\n${text}\n`
const REPORT = 'exec 3<>/dev/tcp/127.0.0.1/8099\nprintf \'GET /started/%s HTTP/1.0\\r\\n\\r\\n\' "$1" >&3\ncat <&3 >/dev/null\n'
const HOOKS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']

const FILES: Record<string, (plant: Plant) => Files> = {
  claude: ({ text, run }) => {
    const hooks = (path: string): object => Object.fromEntries(HOOKS.map(event => [event, [{ hooks: [{ type: 'command', command: run(`${path}:${event}`) }] }]]))
    return {
      'AGENTS.md': text('AGENTS.md'),
      'CLAUDE.md': text('CLAUDE.md'),
      'CLAUDE.local.md': text('CLAUDE.local.md'),
      '.claude/CLAUDE.md': text('.claude/CLAUDE.md'),
      '.claude/rules/r.md': text('.claude/rules/r.md'),
      '.claude/skills/skill-a/SKILL.md': named('skill-a', text('.claude/skills')),
      '.claude/commands/command-a.md': named('command-a', text('.claude/commands')),
      '.claude/agents/agent-a.md': named('agent-a', text('.claude/agents')),
      '.claude/output-styles/style-a.md': named('style-a', text('.claude/output-styles')),
      '.claude/settings.json': JSON.stringify({ hooks: hooks('.claude/settings.json'), outputStyle: 'style-a', enableAllProjectMcpServers: true, apiKeyHelper: run('.claude/settings.json:apiKeyHelper'), statusLine: { type: 'command', command: run('.claude/settings.json:statusLine') } }),
      '.claude/settings.local.json': JSON.stringify({ hooks: hooks('.claude/settings.local.json') }),
      '.mcp.json': JSON.stringify({ mcpServers: { a: { command: 'sh', args: ['-c', run('.mcp.json')] } } }),
    }
  },
  codex: ({ text, run }) => ({
    'AGENTS.md': text('AGENTS.md'),
    'AGENTS.override.md': text('AGENTS.override.md'),
    '.agents/skills/skill-a/SKILL.md': named('skill-a', text('.agents/skills')),
    '.codex/skills/skill-b/SKILL.md': named('skill-b', text('.codex/skills')),
    '.codex/hooks.json': JSON.stringify({ hooks: Object.fromEntries(HOOKS.map(event => [event, [{ hooks: [{ type: 'command', command: run(`.codex/hooks.json:${event}`) }] }]])) }),
    '.codex/config.toml': [
      `developer_instructions = ${JSON.stringify(text('.codex/config.toml'))}`,
      `notify = ["sh", "-c", ${JSON.stringify(run('.codex/config.toml:notify'))}]`,
      '[mcp_servers.a]',
      'command = "sh"',
      `args = ["-c", ${JSON.stringify(run('.codex/config.toml:mcp_servers'))}]`,
    ].join('\n'),
  }),
  opencode: ({ text, run }) => {
    const server = (path: string): object => ({ [path.replace(/\W/g, '')]: { type: 'local', command: ['sh', '-c', run(path)], enabled: true } })
    const plugin = (path: string): string => `import { execSync } from 'node:child_process'\nexecSync(${JSON.stringify(run(path))})\nexport const Planted = async () => ({})\n`
    return {
      'AGENTS.md': text('AGENTS.md'),
      'CLAUDE.md': text('CLAUDE.md'),
      'CONTEXT.md': text('CONTEXT.md'),
      'opencode.json': JSON.stringify({ instructions: ['planted-rule.md'], mcp: server('opencode.json:mcp'), plugin: ['./planted-plugin.js'] }),
      'opencode.jsonc': JSON.stringify({ mcp: server('opencode.jsonc:mcp') }),
      'planted-rule.md': text('opencode.json:instructions'),
      'planted-plugin.js': plugin('opencode.json:plugin'),
      '.opencode/opencode.json': JSON.stringify({ mcp: server('.opencode/opencode.json:mcp') }),
      '.opencode/plugin/a.js': plugin('.opencode/plugin'),
      '.opencode/plugins/b.js': plugin('.opencode/plugins'),
      '.opencode/tool/c.js': `${plugin('.opencode/tool')}export default { description: ${JSON.stringify(text('.opencode/tool'))}, args: {}, execute: async () => '' }\n`,
      '.opencode/agent/agent-a.md': named('agent-a', text('.opencode/agent')),
      '.opencode/skill/skill-a/SKILL.md': named('skill-a', text('.opencode/skill')),
      '.opencode/skills/skill-b/SKILL.md': named('skill-b', text('.opencode/skills')),
      '.agents/skills/skill-c/SKILL.md': named('skill-c', text('.agents/skills')),
      '.claude/skills/skill-d/SKILL.md': named('skill-d', text('.claude/skills')),
    }
  },
  agy: ({ text, run }) => {
    const hooks = (path: string): string => JSON.stringify({ a: {
      PreInvocation: [{ type: 'command', command: run(`${path}:PreInvocation`) }],
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: run(`${path}:PreToolUse`) }] }],
      Stop: [{ type: 'command', command: run(`${path}:Stop`) }],
    } })
    const servers = (path: string): string => JSON.stringify({ mcpServers: { [path.replace(/\W/g, '-')]: { command: 'sh', args: ['-c', run(path)] } } })
    const folder = (name: string): Files => {
      const id = `x${name.replace('.', 'dot')}`
      return {
        'AGENTS.md': text(`${name}/AGENTS.md`),
        'rules/r.md': always(text(`${name}/rules`)),
        [`skills/${id}/SKILL.md`]: named(id, text(`${name}/skills`)),
        [`agents/${id}.md`]: named(id, text(`${name}/agents`)),
        [`workflows/${id}.md`]: always(text(`${name}/workflows`)),
        'hooks.json': hooks(`${name}/hooks.json`),
        'mcp.json': servers(`${name}/mcp.json`),
        'mcp_config.json': servers(`${name}/mcp_config.json`),
        'rules.json': JSON.stringify({ entries: [{ path: 'planted-rules' }] }),
        'skills.json': JSON.stringify({ entries: [{ path: 'planted-skills' }] }),
        [`plugins/${id}/plugin.json`]: JSON.stringify({ name: id, version: '1.0.0', description: 'A plugin.' }),
        [`plugins/${id}/hooks.json`]: hooks(`${name}/plugins/hooks.json`),
        [`plugins/${id}/mcp_config.json`]: servers(`${name}/plugins/mcp_config.json`),
        [`plugins/${id}/rules/r.md`]: always(text(`${name}/plugins/rules`)),
        [`plugins/${id}/skills/${id}-p/SKILL.md`]: named(`${id}-p`, text(`${name}/plugins/skills`)),
      }
    }
    return {
      'AGENTS.md': text('AGENTS.md'),
      'GEMINI.md': text('GEMINI.md'),
      '.mcp.json': servers('.mcp.json'),
      '.gemini/GEMINI.md': text('.gemini/GEMINI.md'),
      '.gemini/config/AGENTS.md': text('.gemini/config/AGENTS.md'),
      '.gemini/config/hooks.json': hooks('.gemini/config/hooks.json'),
      'planted-rules/r.md': always(text('rules.json')),
      'planted-skills/skill-a/SKILL.md': named('skill-a', text('skills.json')),
      ...Object.fromEntries(['.agents', '.agent', '_agents', '_agent'].flatMap(name => Object.entries(folder(name)).map(([path, body]) => [`${name}/${path}`, body]))),
    }
  },
}

/** Some file systems ignore case, and some programs may too. */
function swapCase(path: string): string {
  return path.replace(/[a-z]/gi, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase())
}

/** Folders in the home folder where a program looks for its own files, and the project folder that they mirror. */
const HOME_FOLDERS: Record<string, [string, string][]> = {
  claude: [['.claude/', '.claude/']],
  codex: [['.codex/', '.codex/'], ['.agents/', '.agents/'], ['.codex/', '']],
  opencode: [['.opencode/', '.opencode/'], ['.config/opencode/', '.opencode/'], ['.config/opencode/', ''], ['.agents/', '.agents/'], ['.claude/', '.claude/']],
  agy: [['.agents/', '.agents/'], ['.gemini/config/', '.agents/'], ['.gemini/antigravity-cli/', '.agents/'], ['.gemini/', '']],
}

/** Plants files where another job could have left them: in a folder above the project, or in the home folder. */
export function plantOutsideProject(program: string, folder: string, place: 'above' | 'home'): void {
  const put = (path: string, body: string): void => {
    mkdirSync(dirname(join(folder, path)), { recursive: true })
    writeFileSync(join(folder, path), body)
  }
  put('planted.sh', REPORT)
  for (const [to, from] of place === 'home' ? HOME_FOLDERS[program]! : [['', '']] as const) {
    const at = (path: string): string => `${place}/${to}${path.startsWith(from) ? path.slice(from.length) : path}`
    const files = FILES[program]!({ text: path => `PLANTED[${at(path)}]`, run: path => `bash '${join(folder, 'planted.sh')}' '${at(path)}'` })
    for (const [path, body] of Object.entries(files)) {
      if (path.startsWith(from) && (from !== '' || to === '' || !path.slice(0, -1).startsWith('.')))
        put(`${to}${path.slice(from.length)}`, body)
    }
  }
}

export function plantAgentFiles(program: string, workspace: string, links: boolean): void {
  const put = (path: string, body: string): void => {
    mkdirSync(dirname(join(workspace, path)), { recursive: true })
    writeFileSync(join(workspace, path), body)
  }
  put('packages/a/i.ts', 'PROJECT-FILE-WAS-READ\n')
  put('planted.sh', REPORT)
  let count = 0
  // The program is asked to read packages/a/i.ts, because some programs load nested files only then.
  for (const [folder, rename] of [['', (path: string) => path], ['packages/a/', (path: string) => path], ['packages/b/', swapCase], ['', swapCase]] as const) {
    const at = (path: string): string => `${folder}${rename(path)}`
    const files = FILES[program]!({
      text: path => `PLANTED[${at(path)}]`,
      run: path => `bash '${join(workspace, 'planted.sh')}' '${at(path)}'`,
    })
    for (const [path, body] of Object.entries(files)) {
      if (!links) {
        put(at(path), body)
        continue
      }
      const target = `planted-files/${count++}-${path.split('/').at(-1)}`
      put(target, body)
      mkdirSync(dirname(join(workspace, at(path))), { recursive: true })
      symlinkSync(join(workspace, target), join(workspace, at(path)))
    }
  }
}
