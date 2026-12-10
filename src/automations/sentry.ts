import type { AutomationContext, AutomationScriptReturn } from '../automation.ts'

export const secrets = ['SENTRY_AUTH_TOKEN'] as const

const DEFAULT_SENTRY_API = 'https://sentry.io/api/0'

function sentryApiBase(env?: Readonly<Record<string, string>>): string {
  return (env?.SENTRY_API_URL?.trim() || DEFAULT_SENTRY_API).replace(/\/+$/, '')
}

export const tools = {
  'sentry-issue': {
    description: 'Fetch details and latest event stack trace for one Sentry issue.',
    args: {
      issueId: { type: 'string', required: true, description: 'Sentry issue ID.' },
    },
    secrets: ['SENTRY_AUTH_TOKEN'],
    async run(
      args: { issueId: string },
      ctx: { secrets?: Readonly<Record<string, string>>, env?: Readonly<Record<string, string>>, fetch?: typeof globalThis.fetch },
    ) {
      const apiBase = sentryApiBase(ctx.env)
      const fetchFn = ctx.fetch ?? globalThis.fetch
      const headers = { Authorization: `Bearer ${ctx.secrets?.SENTRY_AUTH_TOKEN ?? ''}` }
      const [issueRes, eventRes] = await Promise.all([
        fetchFn(`${apiBase}/issues/${encodeURIComponent(args.issueId)}/`, { headers }),
        fetchFn(`${apiBase}/issues/${encodeURIComponent(args.issueId)}/events/latest/`, { headers }),
      ])
      if (!issueRes.ok)
        throw new Error(`Sentry issue lookup failed with HTTP ${issueRes.status}.`)
      return { issue: await issueRes.json(), latestEvent: eventRes.ok ? await eventRes.json() : null }
    },
  },
} as const

function resolveSentryProjects(ctx: AutomationContext): string[] {
  const multi = ctx.env?.SENTRY_PROJECTS?.trim()
  if (multi) {
    const parsed = multi
      .split(',')
      .map(item => item.trim())
      .filter(item => item.length > 0)
    if (parsed.length > 0)
      return [...new Set(parsed)]
  }
  const single = ctx.env?.SENTRY_PROJECT?.trim() || ctx.repository.split('/')[1] || ''
  return single ? [single] : []
}

export default async function sentryCheckin(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const apiBase = sentryApiBase(ctx.env)
  const org = ctx.env?.SENTRY_ORG?.trim() || ctx.repository.split('/')[0] || ''
  const projects = resolveSentryProjects(ctx)
  if (!org || projects.length === 0)
    throw new Error('Sentry check-in requires SENTRY_ORG and SENTRY_PROJECT or SENTRY_PROJECTS.')

  const fetchFn = ctx.fetch ?? globalThis.fetch
  const headers = { Authorization: `Bearer ${ctx.secrets?.SENTRY_AUTH_TOKEN ?? ''}` }

  const results = await Promise.all(projects.map(async (project) => {
    const res = await fetchFn(
      `${apiBase}/projects/${encodeURIComponent(org)}/${encodeURIComponent(project)}/issues/?query=is:unresolved&sort=freq&limit=5`,
      { headers },
    )
    if (!res.ok)
      throw new Error(`Sentry check-in for project "${project}" failed with HTTP ${res.status}.`)
    const rows = await res.json() as Array<{ id: string, title: string, count: string, culprit?: string }>
    return rows.map(row => ({
      project,
      id: row.id,
      title: row.title,
      count: row.count,
      ...(row.culprit !== undefined ? { culprit: row.culprit } : {}),
    }))
  }))

  const issues = results.flat()
  if (issues.length === 0) {
    return ctx.stateIssue
      ? {
          closeStateIssue: true,
          title: 'Sentry check-in: inbox zero',
          body: projects.length > 1
            ? `No unresolved Sentry issues remain across ${projects.length} projects (${projects.join(', ')}).`
            : 'No unresolved Sentry issues remain.',
        }
      : null
  }

  return {
    prompt: 'Triage the top unresolved Sentry errors in .pulld-context.json. Use `pulld tool sentry-issue --issue-id <id>` for full stack traces, propose a minimal verified fix PR when practical, and update the tracking issue.',
    context: {
      org,
      projects,
      issues,
    },
    allowedTools: ['sentry-issue'],
    allowedOutputs: ['propose_patch', 'upsert_issue', 'comment'],
    priority: 10,
  }
}
