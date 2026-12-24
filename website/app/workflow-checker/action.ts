import type { Answer } from './conditions.ts'
import type { SourceId } from './facts.ts'
import type { ClaudeStep, Mapping, Workflow } from './workflow.ts'
import { NO, perhaps, YES } from './conditions.ts'
import { ACTION_VERSION } from './facts.ts'
import { isMapping } from './workflow.ts'

/** What Claude's action does with a pull request event, once GitHub has started it. */
export interface Inside extends Answer {
  fault?: 'github login' | 'prompt'
  reason?: { text: string, source: SourceId }
}

/** The settings in `action.yml`. Others do nothing, or belong to a version that we have not read. */
const SETTINGS = 'trigger_phrase assignee_trigger label_trigger base_branch branch_prefix branch_name_template allowed_bots allowed_non_write_users allow_fork_prs restrict_untrusted_prs include_comments_by_actor exclude_comments_by_actor prompt settings anthropic_api_key claude_code_oauth_token anthropic_federation_rule_id anthropic_organization_id anthropic_service_account_id anthropic_workspace_id anthropic_oidc_audience github_token use_bedrock use_vertex use_foundry claude_args additional_permissions use_sticky_comment classify_inline_comments use_commit_signing ssh_signing_key bot_id bot_name track_progress include_fix_links path_to_claude_code_executable path_to_bun_executable display_report show_full_output plugins plugin_marketplaces'.split(' ')

/** The text after the @, with the comment that names the version of a commit. */
function versionOf({ text }: Workflow, { step }: ClaudeStep): string {
  const uses = String(step.uses)
  const line = text.split('\n').find(row => row.includes(uses) && row.trim()[0] !== '#') ?? ''
  const comment = line.slice(line.indexOf(uses) + uses.length)
  return /@[\da-f]{40}$/.test(uses) ? /^["']?\s+#\s*(v1(?:\.\d+)*)\b/.exec(comment)?.[1] ?? 'commit' : uses.split('@')[1]!
}

function hasClaudeLogin(workflow: Workflow, { inputs, jobId, step }: ClaudeStep): boolean {
  const env = Object.assign({}, ...[workflow.root.env, workflow.jobs[jobId]!.env, step.env].filter(isMapping)) as Mapping
  return Boolean(inputs.anthropic_api_key || inputs.claude_code_oauth_token || env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN
    || (inputs.anthropic_federation_rule_id && inputs.anthropic_organization_id)
    || [inputs.use_bedrock, inputs.use_vertex, inputs.use_foundry].includes('true'))
}

/** The job token can prove who the job is. GitHub gives this right only when the file asks for it. */
function mayUseIdToken(workflow: Workflow, { jobId }: ClaudeStep): boolean {
  const permissions = workflow.jobs[jobId]!.permissions ?? workflow.root.permissions
  return permissions === 'write-all' || (isMapping(permissions) && permissions['id-token'] === 'write')
}

export function readAction(workflow: Workflow, claude: ClaudeStep): Inside {
  const { inputs } = claude
  const version = versionOf(workflow, claude)
  if (!/^v1(?:\.\d+)*$/.test(version))
    return perhaps(version === 'commit' ? 'the commit of Claude’s action (the file does not name its version)' : `the version \`${version}\` (we have not read it)`)
  const setting = Object.keys(inputs).find(name => !SETTINGS.includes(name))
  if (setting)
    return perhaps(`the setting \`${setting}\` (${ACTION_VERSION} does not have it)`)
  if (!inputs.github_token && !mayUseIdToken(workflow, claude))
    return { ...NO, fault: 'github login', reason: { text: 'The run starts, then fails: the job has no `id-token: write`, so Claude cannot log in to GitHub.', source: 'githubLogin' } }
  if (!inputs.prompt) {
    return inputs.track_progress && inputs.track_progress !== 'false'
      ? perhaps(`\`${inputs.trigger_phrase || '@claude'}\` in the title or the description`)
      : { ...NO, fault: 'prompt', reason: { text: 'The run starts, but the step has no `prompt`, so Claude does nothing.', source: 'trigger' } }
  }
  if (!inputs.prompt.replace(/\$\{\{[\s\S]*\}\}/, '').trim())
    return perhaps('the prompt (it is not in this file)')
  if (!hasClaudeLogin(workflow, claude))
    return perhaps('a login for Claude (we did not find one)')
  const plugin = readPlugin(claude)
  return plugin && !plugin.isInstalled ? perhaps('the `code-review` plugin (the step does not install it)') : YES
}

export interface Plugin {
  isInstalled: boolean
  /** `--comment` is in the command. */
  posts: boolean
  /** Nothing else in the step can change what the plugin does. */
  isAlone: boolean
}

export const LINE_TOOL = 'mcp__github_inline_comment__create_inline_comment'
const COMMAND = '/code-review:code-review'

/** Anthropic's review plugin has rules of its own. Two marketplaces install the same one. */
export function readPlugin({ inputs }: ClaudeStep): Plugin | undefined {
  const prompt = inputs.prompt ?? ''
  if (!prompt.includes(COMMAND))
    return undefined
  const [command, ...options] = prompt.trim().replace(/\$\{\{[^}]*\}\}/g, '${}').split(/\s+/)
  return {
    isInstalled: /(?:^|\s)code-review@(?:claude-plugins-official|claude-code-plugins)(?:\s|$)/.test(inputs.plugins ?? '') && /github\.com\/anthropics\/(?:claude-plugins-official|claude-code)(?:\.git)?(?:\s|$)/.test(inputs.plugin_marketplaces ?? ''),
    posts: /\s--comment\b/.test(prompt),
    isAlone: command === COMMAND && options.every(option => option === '--comment' || option.includes('${}')) && ['', 'false'].includes(inputs.track_progress ?? ''),
  }
}

export function tracksProgress(inputs: Record<string, string>): boolean {
  return inputs.track_progress === 'true'
}

/** `yes` when the arguments name the tool for comments on lines and nothing that we do not read. */
export function allowsLineComments({ inputs }: ClaudeStep): Answer['truth'] {
  const args = (inputs.claude_args ?? '').replace(/^\s*#.*$/gm, '')
  const flags = args.match(/(?<![\w-])--[\w-]+/g) ?? []
  if (args.includes('${{') || flags.some(flag => !['--allowedTools', '--allowed-tools', '--max-turns', '--model'].includes(flag)))
    return 'perhaps'
  return args.split(/(?<![\w-])--/).some(part => /^allowed-?tools[\s=]/i.test(part) && part.includes(LINE_TOOL)) ? 'yes' : 'no'
}
