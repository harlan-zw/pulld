<h1>pulld</h1>

[![GitHub release](https://img.shields.io/github/v/release/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130)](https://github.com/harlan-zw/pulld/releases)
[![license](https://img.shields.io/github/license/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130)](https://github.com/harlan-zw/pulld/blob/main/LICENSE.md)
![Node.js >=24](https://img.shields.io/badge/node-%3E%3D24-555b66?style=flat&labelColor=1b2130)

> Self-hosted, zero-API-key, agent-agnostic pull request daemon for GitHub Actions.

<p align="center">
<table>
<tbody>
<td align="center">
<sub>Made possible by my <a href="https://github.com/sponsors/harlan-zw">Sponsor Program 💖</a><br> Follow me <a href="https://twitter.com/harlan_zw">@harlan_zw</a> 🐦 • Join <a href="https://discord.gg/275MBUBvgP">Discord</a> for help</sub><br>
</td>
</tbody>
</table>
</p>

## Why Pulld

Adding AI pull request reviews across GitHub repositories usually means paying for a hosted review SaaS, storing long-lived API keys in GitHub Actions secrets, or locking into one provider.

Pulld keeps your local `claude`, `codex`, `agy`, and `opencode` logins on your own machine behind an outbound daemon. GitHub Actions authenticates to your Cloudflare Durable Object relay with short-lived OIDC tokens (`id-token: write`) and uploads a stripped repository snapshot. The daemon runs your local agent providers in an isolated workspace directory (wrap `pulld start` in Bubblewrap or Docker for OS-level isolation), and GitHub Actions validates every proposed change against repository policy before publishing.

| Component | Role | What stays there |
| --- | --- | --- |
| **GitHub Actions** | Authenticates with OIDC, uploads a stripped snapshot, verifies patches, and publishes safe outputs. | Short-lived OIDC tokens, `GITHUB_TOKEN`, and optional bot credentials. |
| **Cloudflare Relay** | Verifies GitHub Actions OIDC claims and streams job events over WebSockets (`relay/`). | OIDC allowlists and active job streams; zero provider credentials or repo secrets. |
| **Self-Hosted Daemon** | Connects outbound via `pulld start`, runs local agent providers in an isolated workspace (and an outer OS sandbox when configured), and proposes structured outputs. | Local CLI logins (`claude`, `codex`, `agy`, `opencode`), MCP servers, and host files. |

## Features

- 🔐 **Zero-API-key OIDC relay:** GitHub Actions authenticates with short-lived OIDC tokens (`id-token: write`), so personal CLI logins and API keys stay off GitHub runners.
- 🔁 **Multi-provider failover:** runs `claude`, `codex`, `agy`, and `opencode` in `driverOrder`, with automatic rate-limit cooldown failover when a provider reaches usage limits.
- ⚡ **Zero-touch GitHub Actions workflows:** one reusable caller handles pull request reviews, `@pulld` commands, review thread replies, and GitHub issue triage without per-repo GitHub Actions workflow edits.
- 📜 **Declarative `.pulld.yaml` policy:** reads presets, specialist reviewers, sensitive paths, protected paths, and labels from the target base branch (or default branch) so untrusted pull requests cannot expand permissions.
- ✏️ **Owner-only PR conformance:** set `prConformance: true` in `.pulld.yaml` to auto-fix non-conforming pull request titles and descriptions for the repository owner or an explicit `authors` allowlist.
- 🧪 **Bubblewrap warm verify loop:** applies `propose_patch` diffs in-runner, runs your `verify` command inside Bubblewrap when available (falling back to `bash` with a minimal sanitized environment), and streams failures back to the live agent for up to `max-verify-rounds` retries.
- 🛡️ **Merge-safe review UX:** posts blocking findings inline while keeping non-blocking follow-ups out of review threads by default, alongside a collapsed `Score breakdown`, `[run logs]`, and optional `[AI policy]`.
- 🧭 **Fleet CLI:** use `pulld onboard` to configure repository variables, stdin-piped secrets, and starter files, and run zero-LLM `pulld digest` to update one pinned cross-repo Needs You issue.

## Setup

### Prerequisites

- Node.js 24 or newer
- One authenticated local agent provider CLI (`claude`, `codex`, `agy`, or `opencode`)
- A Cloudflare account for deploying `relay/`
- GitHub CLI (`gh`) for `pulld onboard`

Reusable GitHub Actions workflows (`uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0`) run directly from GitHub with zero npm install.

The `pulld` CLI is not published on npm yet. To run the daemon or fleet CLI locally, clone and build from source:

```bash
git clone https://github.com/harlan-zw/pulld.git
cd pulld
pnpm install
pnpm build
node dist/cli.mjs --help
```

The commands below use `pulld` as shorthand for `node dist/cli.mjs`.

### 1. Deploy the Cloudflare relay

Install dependencies and deploy the Durable Object relay from `relay/` in a subshell so your terminal stays in the repository root:

```bash
(cd relay && pnpm install && pnpm exec wrangler deploy)
```

Set `PULLD_DAEMON_TOKEN` and your OIDC allowlist (`PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`) on the deployed relay. See [relay/README.md](./relay/README.md) for all relay settings.

### 2. Sandbox and start the local daemon

Check local CLI readiness and scaffold `~/.config/pulld/profile.yaml`:

```bash
pulld auth
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Before running `pulld start`, wrap the daemon in an OS sandbox so host files stay hidden from agent CLIs. `pulld start` still launches local agent providers directly when Bubblewrap (`bwrap`) is unavailable, and providers such as `opencode` enable Bash on trusted jobs.

On Linux hosts, install [examples/sandbox/pulld-daemon-bwrap.service](./examples/sandbox/pulld-daemon-bwrap.service) and follow [Sandbox the Pulld daemon](./docs/guides/sandbox.md) to run `pulld start` inside Bubblewrap (`bwrap`) or Docker. For quick local testing inside an isolated host or container, connect directly:

```bash
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

### 3. Onboard a repository

Preview repository setup first with `--dry-run`. `pulld onboard` reads secret files from disk and pipes them to `gh` over stdin instead of passing secret values as CLI arguments:

```bash
pulld onboard owner/repo \
  --relay-url https://pulld-relay.<your-subdomain>.workers.dev \
  --app-id 123456 \
  --app-private-key-file ~/.config/pulld/app.pem \
  --ai-policy-url https://example.com/ai-policy \
  --preset balanced \
  --pr-conformance \
  --dir ./repo \
  --dry-run
```

Pass `--fork-commands` only when you opt in to generating `pulld-commands.yml` for label-triggered fork reviews; on public repositories, GitHub requires `pull_request_target` to be enabled in Actions settings.

To wire a repository manually, set `PULLD_RELAY_URL` as an organization or repository variable and add `.github/workflows/pulld.yml` (see [examples/workflows/pulld.yml](./examples/workflows/pulld.yml)):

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

jobs:
  pulld:
    if: ${{ github.event_name != 'pull_request' || (github.event.pull_request.head.repo.full_name == github.repository && !github.event.pull_request.draft) }}
    uses: harlan-zw/pulld/.github/workflows/pulld.yml@v0
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

Pass only `PULLD_APP_PRIVATE_KEY` and `PULLD_GITHUB_TOKEN` explicitly under `secrets:` instead of inheriting all repository secrets. Leave both unset to publish with `GITHUB_TOKEN`, or configure `PULLD_APP_ID` with `PULLD_APP_PRIVATE_KEY` for a GitHub App bot.

Customize repository policy in `.pulld.yaml` on your default branch and on any other base branch that receives pull requests:

```yaml
preset: balanced
verify: pnpm check
autoMerge: false
prConformance: true
reviewers:
  - correctness
  - security
mergeRisk:
  ignorePaths:
    - '**/dist/**'
    - '**/*.snap'
  sensitivePaths:
    - '**/migrations/**'
    - '**/auth/**'
protectedPaths:
  - 'deploy/**'
labels:
  ready: ready
  spec: needs-spec
  needsInfo: needs-info
```

Active `.pulld.yaml` fields:

| Field | Purpose |
| --- | --- |
| `preset` | Starter review preset (`strict`, `balanced`, `frugal`, or `rapid`). Defaults to `balanced`. |
| `verify` | Command run in-runner inside Bubblewrap when available (falling back to `bash` with a minimal sanitized environment) to verify agent patches. |
| `autoMerge` | Opt-in auto-merge for verified low-risk pull requests (`true` or `false`). |
| `prConformance` | Auto-fix owner pull request titles and descriptions (`true` or `{ authors: [...] }`). |
| `reviewers` | Specialist review roles (`correctness`, `security`, `regression`, `perf`). |
| `mergeRisk.sensitivePaths` | Glob patterns that elevate review risk and model tier. |
| `mergeRisk.ignorePaths` | Glob patterns excluded from merge-risk scoring and review noise. |
| `protectedPaths` | Glob patterns blocked from agent patch proposals. |
| `labels` | Label names for `ready`, `spec`, and `needsInfo`. |

## Guides

| Guide | Covers |
| --- | --- |
| [Run your first review](./docs/guides/first-review.md) | End-to-end setup for the relay, local daemon, and first pull request review. |
| [Run Pulld in GitHub Actions](./docs/guides/github-ci-bridge.md) | OIDC relay trust flow, fork-safe reviews, and GitHub Actions setup. |
| [Configure workflows](./docs/guides/workflows.md) | Event routing, `.pulld.yaml` policy, GitHub issue state (`state-key`), and codemode scripts. |
| [Sandbox the Pulld daemon](./docs/guides/sandbox.md) | Four-layer threat model, two-tier daemon profile, and Linux Bubblewrap (`bwrap`) isolation. |
| [Operate Pulld](./docs/guides/operations.md) | Inspecting workflow runs, pausing admission, cancellation, and operator controls. |
| [Provider Compliance Guide](./COMPLIANCE.md) | Credential isolation and provider terms for Claude, Codex, Antigravity, and Ollama. |

## Workflows

### Reusable GitHub Actions Workflows (`@v0`)

Every reusable GitHub Actions workflow falls back to `vars.PULLD_RELAY_URL` when `relay-url` is omitted. For optional bot credentials, `pulld.yml`, `run-fork-review.yml`, and `automations.yml` accept `PULLD_APP_PRIVATE_KEY` and `PULLD_GITHUB_TOKEN` (or lowercase `app-private-key` and `github-token`), while `run.yml` and `verify-release.yml` declare lowercase `app-private-key` and `github-token` mapped from your repository secrets.

| Reusable GitHub Actions workflow | Purpose | Example |
| --- | --- | --- |
| `harlan-zw/pulld/.github/workflows/pulld.yml@v0` | Zero-touch caller for pull request reviews, `@pulld` commands, review threads, and GitHub issues. | [pulld.yml](./examples/workflows/pulld.yml) |
| `harlan-zw/pulld/.github/workflows/run.yml@v0` | Same-repo reviews, commands, and verified patch jobs with queue `priority` and optional `allow-push-to-pr-branch`. | [pulld-review.yml](./examples/workflows/pulld-review.yml), [pulld-repair.yml](./examples/workflows/pulld-repair.yml) |
| `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` | Zero-checkout fork pull request review clamped to `trust-tier: untrusted` and `post_review,comment`. | [pulld-commands.yml](./examples/workflows/pulld-commands.yml) |
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Scheduled and `workflow_dispatch` maintenance runs with `routine` or codemode `script` (see [ci-watch.ts](./examples/automations/ci-watch.ts)), `verify`, and `state-key`. | [pulld-automations.yml](./examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks on published releases that wake the daemon when checks fail. | [pulld-verify-release.yml](./examples/workflows/pulld-verify-release.yml) |

### Companion Fleet Workflows

Copy these helper GitHub Actions workflows into a central control repository or any individual repository:

| Example GitHub Actions workflow | Purpose |
| --- | --- |
| [pulld-fleet-automations.yml](./examples/workflows/pulld-fleet-automations.yml) | Central clock that sends `workflow_dispatch` across repositories so GitHub does not pause schedules after 60 days of inactivity. |
| [pulld-fleet-digest.yml](./examples/workflows/pulld-fleet-digest.yml) | Daily zero-LLM cross-repo Needs You digest written to one pinned GitHub state issue (`<!-- pulld:state:fleet-needs-you -->` when run via `pulld digest`). |
| [pulld-stack-retarget.yml](./examples/workflows/pulld-stack-retarget.yml) | Retargets open stacked pull requests back to the parent base branch when the parent merges. |
| [pulld-repair.yml](./examples/workflows/pulld-repair.yml) | Opt-in pull request branch repair using `allow-push-to-pr-branch: true` and in-runner `verify`. |

## CLI Commands

| Command | Purpose |
| --- | --- |
| `pulld init` | Probe local agent CLIs and scaffold `~/.config/pulld/profile.yaml`. |
| `pulld onboard <owner/repo>` | Configure GitHub Actions variables, stdin-piped secrets via `gh`, starter GitHub Actions workflows, and `.pulld.yaml`. |
| `pulld digest` | Update the pinned cross-repo Needs You digest issue (`<!-- pulld:state:fleet-needs-you -->`). |
| `pulld start` | Connect the daemon to the relay and claim jobs. |
| `pulld ps` | List connected daemons and active jobs on the relay. |
| `pulld submit` | Enqueue a manual job from your terminal. |
| `pulld watch <job-id>` | Stream live job events with reconnect replay. |
| `pulld cancel <job-id>` | Cancel a queued or running job. |
| `pulld action` | Run the GitHub Actions job dispatcher and Safe Outputs Publisher. |
| `pulld collect <routine>` | Collect typed pre-flight context JSON (`ci-review`, `dependency-updates`, or `stale-prs`). |
| `pulld tool <list\|name>` | List or call runner-brokered read-only tools from a trusted Pulld job sandbox. |
| `pulld auth` | Check local agent provider CLI readiness. |
| `pulld version` | Print the installed Pulld version. |

## Presets and API

Import `pulld/presets` to resolve typed review policies and merge-risk gates from four built-in presets:

| Preset | Focus | Reviewers | Default model tier |
| --- | --- | --- | --- |
| `strict` | Maximum safety | `correctness`, `security`, `regression` | `flagship` |
| `balanced` | Speed and safety | `correctness` | `flagship` (`standard` stage 1) |
| `frugal` | Minimum token cost | `correctness` | `standard` (`fast` stage 1) |
| `rapid` | Maximum ship speed | `correctness` | `fast` |

High-risk changes (sensitive paths, external forks, or low ease scores) always elevate to the `flagship` model tier across every preset.

```ts
import { resolveReviewPolicy } from 'pulld/presets'

const resolved = resolveReviewPolicy({ preset: 'strict' })
if (resolved._tag === 'Ok')
  console.log(resolved.value.reviewers)
```

Use `definePulldPlugin` to configure custom GitHub App bot identity, authorize jobs, or filter proposals before publication:

```ts
import { definePulldPlugin, ok } from 'pulld'

export const myBotPlugin = definePulldPlugin({
  name: 'my-org-bot',
  identity: {
    actorLogin: 'my-org-agent[bot]',
    gitName: 'my-org-agent[bot]',
    gitEmail: 'my-org-agent[bot]@users.noreply.github.com',
  },
  authorizeJob: () => ok(undefined),
})
```

Use `definePulldTool` and `createPulldToolRegistry` to register typed read-only tools executed in GitHub Actions and brokered to trusted jobs over the relay. Built-in read tools (`ci-run-log`, `pr-list`, `issue-get`, `deps-outdated`) keep repository tokens off the daemon while scrubbing outputs before they return.

Package entry points: `pulld`, `pulld/protocol`, `pulld/profile`, `pulld/daemon`, `pulld/drivers`, `pulld/publisher`, `pulld/github`, and `pulld/presets`.

## License

[MIT](./LICENSE.md)
