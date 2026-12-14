<p align="center">
  <a href="https://pulld.dev">
    <img src="./website/public/brand/github-banner.jpg" alt="Pulldemon" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://pulld.dev"><img alt="pulld.dev" src="https://img.shields.io/badge/site-pulld.dev-111316?style=flat&labelColor=1b2130&color=5BE4A8"></a>
  <a href="https://www.npmjs.com/package/pulldemon"><img alt="npm version" src="https://img.shields.io/npm/v/pulldemon?style=flat&color=555b66&labelColor=1b2130"></a>
  <a href="https://github.com/harlan-zw/pulld/releases"><img alt="GitHub release" src="https://img.shields.io/github/v/release/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130"></a>
  <a href="https://github.com/harlan-zw/pulld/blob/main/LICENSE.md"><img alt="license" src="https://img.shields.io/github/license/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-%3E%3D24-555b66?style=flat&labelColor=1b2130">
</p>

<div align="center">
<table>
<tbody>
<tr>
<td align="center">
<sub>Made possible by my <a href="https://github.com/sponsors/harlan-zw">Sponsor Program 💖</a><br> Follow me <a href="https://twitter.com/harlan_zw">@harlan_zw</a> 🐦 • Join <a href="https://discord.gg/275MBUBvgP">Discord</a> for help</sub>
</td>
</tr>
</tbody>
</table>
</div>

## Why Pulld

AI pull request review in GitHub Actions usually means paying for a hosted SaaS, storing provider API keys in GitHub secrets, or locking into one model.

Pulld keeps your local `claude`, `codex`, `agy`, and `opencode` logins on your own machine behind an outbound daemon. GitHub Actions authenticates to your Cloudflare relay with short-lived OIDC tokens, uploads a stripped snapshot, verifies proposed patches in-runner (inside Bubblewrap when available), and publishes policy-checked outputs so repository secrets never reach the daemon.

## How it works

<p align="center">
  <a href="https://pulld.dev/#how-it-works">
    <img src="./website/public/brand/github-how-it-works.png" alt="How Pulldemon works: GitHub PR sends OIDC and diff to your Cloudflare Relay with zero CI API keys, your machine dials out over outbound WSS inside a bwrap sandbox running local claude, codex, or ollama, and findings return verified in CI." width="100%">
  </a>
</p>

## Features

- 🔐 **Zero API keys:** GitHub Actions authenticates over OIDC (`id-token: write`), keeping provider logins off runners.
- 🔁 **Multi-provider failover:** rotates `claude`, `codex`, `agy`, and `opencode` automatically on rate limits.
- 🛡️ **Local sandboxing:** isolates agent runs on your machine and verifies proposed patches inside Bubblewrap before publishing.
- ⚡ **One reusable workflow:** handles pull request reviews, `@pulld` commands, thread replies, and issue triage.
- 📜 **Base-branch policy:** reads presets, reviewers, and protected paths from `.pulld.yaml` on the base branch.
- ⏱️ **Scheduled automations & isolated tools:** runs zero-token pre-flight gates and brokered read tools (CI logs, deps, Sentry) with secrets kept off the daemon.
- 🧭 **Fleet management:** onboard repositories with `pulld onboard` and track blockers via zero-LLM `pulld digest`.

## Setup

Requires Node.js 24+, one signed-in local CLI (`claude`, `codex`, `agy`, or `opencode`), a Cloudflare account, and `gh` for onboarding.

Reusable GitHub Actions workflows run directly from GitHub (`@v0`). Install the `pulld` CLI from npm via `pulldemon`:

```bash
pnpm add -g pulldemon
pulld --help
```

### 1. Deploy the relay

Clone the repository to deploy the Cloudflare relay Worker:

```bash
git clone https://github.com/harlan-zw/pulld.git
cd pulld/relay
pnpm install && pnpm exec wrangler deploy
```

Set `PULLD_DAEMON_TOKEN` and `PULLD_OIDC_ALLOWED_REPOS` (or `PULLD_OIDC_ALLOWED_OWNERS`). See [relay/README.md](./relay/README.md).

### 2. Sandbox and start the daemon

```bash
pulld auth
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Wrap `pulld start` in Bubblewrap or Docker so agent CLIs cannot see host files (see [Sandbox guide](./docs/guides/sandbox.md) and [pulld-daemon-bwrap.service](./examples/sandbox/pulld-daemon-bwrap.service)).

### 3. Add Pulld to a repository

Preview setup with `pulld onboard owner/repo --relay-url <url> --dry-run` (rerun without `--dry-run` to apply), or add `.github/workflows/pulld.yml` with repo variable `PULLD_RELAY_URL`:

```yaml
name: Pulld

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created, edited]
  pull_request_review_comment:
    types: [created]
  issues:
    types: [opened, labeled]

permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  checks: read
  statuses: read

jobs:
  pulld:
    if: ${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

Optionally add `.pulld.yaml` on your default branch (see [Configure workflows](./docs/guides/workflows.md) for all fields):

```yaml
preset: balanced # strict | balanced | frugal | rapid
verify: pnpm check
prConformance: true
reviewers: [correctness, security]
```

## Automations

Run scheduled maintenance through `harlan-zw/pulld/.github/workflows/automations.yml@v0` with zero-token pre-flight gates and single-issue state tracking:

```yaml
permissions:
  id-token: write
  contents: write
  pull-requests: write
  issues: write
  actions: read

jobs:
  deps:
    uses: harlan-zw/pulld/.github/workflows/automations.yml@v0
    with:
      routine: dependency-updates # or ci-review, stale-prs
      verify: pnpm check
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

`dependency-updates` opens stacked pull requests (minor/patch first, majors stacked on top) and `ci-review` skips waking the daemon when recent runs are green.

For custom checks with isolated credentials (see [examples/automations/sentry.ts](./examples/automations/sentry.ts)), pass `script:`, optional non-secret `script-env:`, and `tool-secrets` so `SENTRY_AUTH_TOKEN` stays inside the runner and never reaches the daemon:

```yaml
with:
  script: examples/automations/sentry.ts
  script-env: |
    SENTRY_PROJECTS=web,worker
  verify: pnpm check
secrets:
  tool-secrets: 'SENTRY_AUTH_TOKEN=${{ secrets.SENTRY_AUTH_TOKEN }}'
```

Test custom tools locally with `SENTRY_AUTH_TOKEN` in `.env`: `pulld tool sentry-issue --issue-id 123 --local --tools examples/automations/sentry.ts --env-file .env`.

Additional portable site automations (`seo-review.ts`, `vitals-review.ts`, `d1-query-review.ts`, `perf-review.ts`, `daily-checkin.ts`, and `ci-watch.ts`) live in [examples/automations/](./examples/automations/); see [Configure workflows](./docs/guides/workflows.md#example-automation-scripts).

## Guides

| Guide | Covers |
| --- | --- |
| [Run your first review](./docs/guides/first-review.md) | Relay, local daemon, and first pull request review. |
| [Run Pulld in GitHub Actions](./docs/guides/github-ci-bridge.md) | OIDC trust flow and fork-safe reviews. |
| [Configure workflows](./docs/guides/workflows.md) | `.pulld.yaml` policy, state keys, and codemode scripts. |
| [Sandbox the Pulld daemon](./docs/guides/sandbox.md) | Threat model and Bubblewrap (`bwrap`) isolation. |
| [Operate Pulld](./docs/guides/operations.md) | Inspecting runs, pausing admission, and cancellation. |
| [Provider Compliance Guide](./COMPLIANCE.md) | Credential isolation and provider terms. |

## Reusable GitHub Actions (`@v0`)

| Workflow | Purpose | Example |
| --- | --- | --- |
| `harlan-zw/pulld/.github/workflows/pulld.yml@v0` | Reviews, `@pulld` commands, threads, and issues. | [pulld.yml](./examples/workflows/pulld.yml) |
| `harlan-zw/pulld/.github/workflows/run.yml@v0` | Same-repo jobs with queue priority and branch repair. | [pulld-review.yml](./examples/workflows/pulld-review.yml) |
| `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` | Zero-checkout fork review (`untrusted`, read-only outputs). | [pulld-commands.yml](./examples/workflows/pulld-commands.yml) |
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Scheduled maintenance with `verify`, `state-key`, and scripts. | [pulld-automations.yml](./examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks that wake the daemon on failure. | [pulld-verify-release.yml](./examples/workflows/pulld-verify-release.yml) |

Fleet companions ([fleet automations](./examples/workflows/pulld-fleet-automations.yml), [fleet digest](./examples/workflows/pulld-fleet-digest.yml), [stack retarget](./examples/workflows/pulld-stack-retarget.yml)) live in [examples/workflows](./examples/workflows).

## CLI & API

Core commands: `pulld init`, `pulld start`, `pulld auth`, `pulld onboard <owner/repo>`, `pulld digest`, `pulld ps`, `pulld submit`, `pulld watch`, `pulld cancel`, `pulld collect`, and `pulld tool`. Run `pulld --help` for flags.

Entry points: `pulldemon`, `pulldemon/presets`, `pulldemon/protocol`, `pulldemon/profile`, `pulldemon/daemon`, `pulldemon/drivers`, `pulldemon/publisher`, `pulldemon/github`, `pulldemon/tools`, and `pulldemon/automation`.

## License

[MIT](./LICENSE.md)
