# External Monitor Recipes

Pulldemon keeps built-in monitors focused on GitHub-native checks (`ci-review`, `dependency-updates`, `eval-review`, `security-audit`) that need only `GH_TOKEN`.
Vendor integrations such as Sentry and Cloudflare D1 plug into `monitors.yml@v0` through the Monitor SDK without bloating `pulldemon` core.

## Monitor SDK Contract

A Monitor script is a TypeScript or JavaScript module checked into your repository (for example, `.pulld/monitors/sentry.ts`).
Pulldemon runs the script inside the GitHub Actions runner before waking your daemon.

```ts
import type { AutomationContext, AutomationScriptReturn } from 'pulldemon'

// 1. Declare only the secret keys this monitor reads from ctx.secrets.
export const secrets = ['SENTRY_AUTH_TOKEN'] as const

// 2. Optionally export read-only brokered tools for the agent to call.
export const tools = {
  'sentry-issue': {
    description: 'Fetch a scrubbed Sentry issue by ID.',
    access: 'read' as const,
    secrets: ['SENTRY_AUTH_TOKEN'] as const,
    args: {
      issueId: { type: 'string' as const, required: true },
    },
    async run(input, ctx) {
      const res = await ctx.fetch(`https://sentry.io/api/0/issues/${encodeURIComponent(input.issueId)}/`, {
        headers: { authorization: `Bearer ${ctx.secrets!.SENTRY_AUTH_TOKEN}` },
      })
      return res.json()
    },
  },
}

// 3. Return null on clean runs to spend zero tokens.
export default async function monitor(ctx: AutomationContext): Promise<AutomationScriptReturn> {
  const token = ctx.secrets.SENTRY_AUTH_TOKEN
  // Query vendor API with ctx.fetch and non-secret config from ctx.env.
  const unresolved = await fetchUnresolvedIssues(token, ctx.env)
  if (unresolved.length === 0) {
    return ctx.stateIssue
      ? { closeStateIssue: true, title: 'Sentry monitor: clear', body: 'No unresolved issues remain.' }
      : null
  }
  return {
    prompt: 'Inspect .pulld-context.json and propose one minimal verified fix pull request.',
    context: { unresolved },
    allowedTools: ['sentry-issue'],
    allowedOutputs: ['propose_patch', 'upsert_issue'],
  }
}
```

### Key Inputs in `monitors.yml@v0`

| Input or Secret | Purpose | Trust Boundary |
| --- | --- | --- |
| `script:` | Repo-relative TS/JS monitor script loaded from the base commit. | Runs inside the GitHub Actions runner before daemon dispatch. |
| `script-env:` | Non-secret `KEY=VALUE` lines or JSON exposed on `ctx.env`. | Safe for project slugs, thresholds, and org names. |
| `tools:` | Extra repo-relative TS/JS read-only tool files. | Executed in the runner; outputs are scrubbed and truncated. |
| `tool-secrets:` | Secret `KEY=VALUE` lines or JSON scoped to declared `secrets`. | Stays inside the runner; never sent to the relay or daemon. |

## Sentry Recipe

Copy [../automations/sentry.ts](../automations/sentry.ts) into `.pulld/monitors/sentry.ts` and call `monitors.yml@v0`:

```yaml
jobs:
  sentry:
    uses: harlan-zw/pulld/.github/workflows/monitors.yml@v0
    with:
      script: .pulld/monitors/sentry.ts
      script-env: |
        SENTRY_ORG=acme
        SENTRY_PROJECTS=web,worker
      verify: pnpm check
    secrets:
      tool-secrets: |
        SENTRY_AUTH_TOKEN=${{ secrets.SENTRY_AUTH_TOKEN }}
      app-private-key: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      github-token: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

## Cloudflare D1 Query Review Recipe

Copy [../automations/d1-query-review.ts](../automations/d1-query-review.ts) into `.pulld/monitors/d1-query-review.ts` and pass Cloudflare credentials via `tool-secrets:`:

```yaml
jobs:
  d1-query-review:
    uses: harlan-zw/pulld/.github/workflows/monitors.yml@v0
    with:
      script: .pulld/monitors/d1-query-review.ts
      script-env: |
        D1_DATABASES=prod-db
      verify: pnpm check
    secrets:
      tool-secrets: |
        CLOUDFLARE_API_TOKEN=${{ secrets.CLOUDFLARE_API_TOKEN }}
        CLOUDFLARE_ACCOUNT_ID=${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
      app-private-key: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      github-token: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

## Local Tool Testing

Test any monitor's custom read-only tools locally before pushing:

```bash
pulld tool sentry-issue --issue-id 123 --local --tools .pulld/monitors/sentry.ts --env-file .env
```

See [../workflows/pulld-monitors.yml](../workflows/pulld-monitors.yml) for a complete workflow combining GitHub-native monitors with a Sentry monitor script.
