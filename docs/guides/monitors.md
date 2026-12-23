# Scheduled monitors

Run scheduled GitHub-native monitors through `harlan-zw/pulld/.github/workflows/monitors.yml@v0`.
Each monitor runs a zero-token pre-flight gate first and wakes an agent only on regression or failure to open one verified fix pull request.

Generate `.github/workflows/pulld-monitors.yml` in one command with `pulld onboard`:

```bash
pulld onboard owner/repo --relay-url https://relay.pulld.dev --monitors ci-review,dependency-updates,eval-review,security-audit --dir .
```

Or call `monitors.yml@v0` directly in a GitHub Actions workflow:

```yaml
permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
  deps:
    uses: harlan-zw/pulld/.github/workflows/monitors.yml@v0
    with:
      monitor: dependency-updates # ci-review | dependency-updates | eval-review | security-audit | custom
      verify: pnpm check
    secrets:
      app-private-key: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      github-token: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

Built-in monitors run with `GH_TOKEN` only:

- **`ci-review`**: Inspects recent CI failures and skips waking the daemon when runs are green.
- **`dependency-updates`**: Opens stacked pull requests (minor and patch updates first, majors stacked on top) and reads npm and GitHub release notes via the `package-release-notes` tool.
- **`eval-review`**: Tracks dismissed findings, reverts and follow-up fixes.
- **`security-audit`**: Checks dependency security advisories and wakes an agent only when actionable findings appear.

Use `pulld eval collect --repo owner/repo` and `pulld eval run --repo owner/repo` to replay repository policy.
Replay uses changed file metadata without calling an agent provider.
In JSON, `incidentRecall` measures the share of known incident cases held for review.
It does not measure whether a reviewer identified the defect.

## Custom external monitors (`script:`)

For external vendor monitors such as Sentry or Cloudflare D1 (see [examples/monitors/README.md](../../examples/monitors/README.md)), pass `script:`, non-secret `script-env:`, and runner-scoped `tool-secrets:`.
Vendor tokens stay inside the GitHub Actions runner and never reach your local daemon:

```yaml
with:
  monitor: custom
  script: examples/automations/sentry.ts
  script-env: |
    SENTRY_PROJECTS=web,worker
  verify: pnpm check
secrets:
  tool-secrets: 'SENTRY_AUTH_TOKEN=${{ secrets.SENTRY_AUTH_TOKEN }}'
  app-private-key: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
  github-token: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

Test custom tools locally with `SENTRY_AUTH_TOKEN` in `.env`:

```bash
pulld tool sentry-issue --issue-id 123 --local --tools examples/automations/sentry.ts --env-file .env
```

## Safe laptop wake catch-up

If your laptop sleeps through a scheduled GitHub Actions monitor, catch up safely after wake (pass `--workflow pulld-monitors.yml`, since `--workflow` defaults to `pulld-automations.yml` for legacy setups):

```bash
pulld monitors run --repo owner/repo --workflow pulld-monitors.yml --interval-hours 24 --dry-run
pulld monitors run --repo owner/repo --workflow pulld-monitors.yml --interval-hours 24
```

`pulld monitors run` dispatches only due workflows and records timestamps in `~/.local/state/pulld/monitors-catchup.json`.
To install automatic wake catch-up alongside your daemon service, [install Pulldemon first](connect-github.md#2-start-the-service). Then pass `--with-catchup` to `pulldemon service install`.

Existing callers on `harlan-zw/pulld/.github/workflows/automations.yml@v0` continue to work without changes.
Use `monitors.yml@v0` for all new setups.
Additional portable scripts (`seo-review.ts`, `vitals-review.ts`, `d1-query-review.ts`, `perf-review.ts`, `daily-checkin.ts`, and `ci-watch.ts`) live in [examples/automations/](../../examples/automations/); see [examples/monitors/](../../examples/monitors/) and [Configure workflows](workflows.md#automations-and-isolated-read-tools).
