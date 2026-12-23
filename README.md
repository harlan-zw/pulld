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

## Why Pulldemon

Review changes in your terminal. Use your own agent provider. Connect GitHub when you’re ready.

On [PR #160](https://github.com/harlan-zw/pulld/pull/160#discussion_r4911346084), Pulldemon found that the GitHub Actions workflow ignored the snapshot encryption key.
[The fix](https://github.com/harlan-zw/pulld/commit/7fea7f1938c4150a39fa705b7aadd89c3a774c19) passed `PULLD_PUBLIC_KEY` to the action.

## Review a change before you push

### Ask your coding agent

From your project, install the [Pulldemon review skill](https://github.com/harlan-zw/pulld/tree/main/skills/pulld-review) for your agent.

```bash
npx skills add harlan-zw/pulld --skill pulld-review
```

Open a new chat in that project and ask your agent for a review.

> Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.

The skill checks your setup and runs the CLI on tracked edits, including staged changes.
The CLI sends the diff and review context to your configured agent provider.
A chat preview uses your current agent alone and gives no Pulldemon verdict.
Neither path posts to GitHub.

No local edits? Ask for the latest commit in a project with at least two commits.
[Compare real findings and fixes](https://pulld.dev/#examples) or [share your first review result](https://pulld.dev/#first-review).

### Run the CLI directly

Use Node.js 24+ and a Git checkout with changes.
You need Bubblewrap on Linux or Seatbelt on macOS.

With a compatible agent provider configured, run these commands from the checkout.

```bash
npx pulldemon doctor
npx pulldemon review
```

Pulldemon sends the diff and review context to your agent provider.
It prints the verdict and findings in your terminal.
You need no GitHub login, relay or daemon.

For a local model, start Ollama and replace the example model with one you have installed.

```bash
export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
export PULLD_HTTP_MODEL=qwen2.5-coder:32b
npx pulldemon doctor
npx pulldemon review --driver http
```

Sandboxed Codex and OpenCode need a local API key.
Keep provider credentials off GitHub and the relay.

## Automate pull request reviews

[Connect a personal public repository](./docs/guides/connect-github.md) to the default pool on `https://relay.pulld.dev`.
Your daemon reviews encrypted snapshots from the same repository.
GitHub Actions posts the review. This setup skips drafts, forks, commands, patches and scheduled work.

The examples below use `pulld` for the installed CLI. You can substitute `npx pulldemon`.

**Upgrading?** `pulld init` now writes only your local profile.
Use `pulld init --with-workflow` to generate the full GitHub Actions workflow during setup.
For reviews alone, use `pulld onboard owner/repo --review-only --dir .` after login.

## How it works

<p align="center">
  <a href="https://pulld.dev/#how-it-works">
    <img src="./website/public/brand/github-how-it-works.png" alt="How Pulldemon works: GitHub PR sends OIDC and diff to your Cloudflare Relay with zero CI API keys, your machine dials out over outbound WSS inside a bwrap sandbox running local claude, codex, or ollama, and findings return verified in CI." width="100%">
  </a>
</p>

Pulldemon separates fast reviews from sandboxed patch verification across two planes.

| Plane | Setup | What it runs |
| --- | --- | --- |
| **Plane 1: Zero-YAML reviews** | Private GitHub App + Cloudflare Relay (`relay.pulld.dev` or self-hosted) | Pull request reviews, comment commands, thread replies, and live status updates. Needs no workflow files in target repos. |
| **Plane 2: GitHub Actions** | Review action or reusable workflow (`@v0`) | Reviews with encrypted snapshots when configured. Full workflows also support verified patches, monitors and runner-only `tool-secrets`. |

For GitHub Actions reviews, live progress appears in `pulld / review` when a GitHub App creates the check run. The PR comment shows the initial status and final result.

## Encrypted Snapshots and Self-Hosted Relay

### Encrypted snapshots on `https://relay.pulld.dev` (Plane 2)

X25519 snapshot E2EE applies to GitHub Actions (Plane 2) runs (`pulld.yml@v0`, `monitors.yml@v0`, `run.yml@v0`, `verify-release.yml@v0`, and standalone `action.yml`).
When `PULLD_PUBLIC_KEY` (`pulld_pk_v1.<key>`) is set as a repository or organization variable (or passed via the `encryption-public-key` workflow input), the GitHub Actions runner seals repository snapshots before upload using ephemeral X25519 key agreement, HKDF-SHA256, and AES-256-GCM authenticated encryption bound to job context (AAD).

- Your private key (`~/.config/pulld/e2ee.key`, `0600`) stays on your local machine and is blocked from agent sandboxes.
- `https://relay.pulld.dev` cannot decrypt Plane 2 snapshots or access your local agent provider logins.
- The relay can read the rest of each job. That includes the prompt, the pull request title, the changed file names, log lines, test output, review findings and any proposed patch, which contains code. It deletes a finished job after 24 hours.
- Plane 1 GitHub App webhook reviews inspect the pull request diff on the relay and GitHub side without snapshot E2EE. Use Plane 2 with `PULLD_PUBLIC_KEY` to encrypt snapshots. Host the relay yourself to keep every job off our relay.

### Self-host your own relay (1 command)

To run the relay inside your own Cloudflare account (Cloudflare Workers + Durable Objects), clone the repository and deploy in one command:

```bash
git clone https://github.com/harlan-zw/pulld.git
npx pulldemon relay deploy --dir ./pulld/relay --name pulld-relay --owners <your-github-login>
```

`pulldemon relay deploy` deploys the Cloudflare Worker from `--dir ./pulld/relay` (or `./relay` inside a checkout), generates and stores relay secrets, and writes `0600` credentials to `~/.config/pulld/daemon.env`.
Pass `--owners <github-login>` (or `--repos owner/repo`) to scope allowed callers, and pass `--dry-run` to preview the plan.

You can also deploy with one click:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harlan-zw/pulld/tree/main/relay)

### Private GitHub App (Plane 1)

For zero-YAML reviews on a self-hosted Plane 1 relay, register a private, least-privilege GitHub App with the manifest wizard:

```bash
pulld app create --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Optional flags:

- To register under a GitHub organization, pass `--org <org>`.
- To enable verified patches (`contents: write`), pass `--allow-patches`.
- To write `PULLD_APP_ID`, `PULLD_APP_PRIVATE_KEY`, and `PULLD_WEBHOOK_SECRET` via Wrangler, pass `--wrangler-dir ./relay`.
- To create the app before deploying the relay, pass `--skip-relay-check`.

Then initialize your profile, install the service or start the daemon, and run health checks:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld service install
pulld doctor --relay https://pulld-relay.<your-subdomain>.workers.dev
```

See [Sandbox guide](./docs/guides/sandbox.md) and [pulld-daemon-bwrap.service](./examples/sandbox/pulld-daemon-bwrap.service) for manual Linux or Docker sandbox setups.

## Execution Lanes and Capacity Controls

Pulldemon separates fast pull request reviews from patch and monitor runs using two execution lanes in `~/.config/pulld/profile.yaml`:

- **`lanes.review`**: Fast, read-only pull request reviews (`allowMcps: false`, `skills: []`).
- **`lanes.patch`**: Verified fixes, repairs, and monitor pull requests with concurrency limits, daily job caps, degraded-priority gates, and optional opt-in craft skills.

```yaml
mode: laptop # laptop | server (or init --mode review-only)
relayUrl: https://relay.pulld.dev
defaultAgent: auto
driverOrder:
  - claude
  - codex
  - opencode

lanes:
  review:
    maxConcurrency: 2
    allowMcps: false
    skills: []
  patch:
    maxConcurrency: 1
    maxJobsPerDay: 4
    minPriorityWhenDegraded: 50
    skills: []
```

Default lane budgets by `pulld init --mode`:

| Mode | `lanes.review` | `lanes.patch` |
| --- | --- | --- |
| `review-only` | `maxConcurrency: 2` | `paused: true`, `maxJobsPerDay: 0` (`allowedLanes: [review]`) |
| `laptop` | `maxConcurrency: 2` | `maxConcurrency: 1`, `maxJobsPerDay: 4`, `minPriorityWhenDegraded: 50` |
| `server` | `maxConcurrency: 3` | `maxConcurrency: 2`, `maxJobsPerDay: 10`, `minPriorityWhenDegraded: 50` |

Control the running daemon live over its `0600` local Unix control socket (or from `npx pulldemon ui`):

```bash
pulld status
pulld pause patch      # accepts review, patch, or all
pulld resume patch     # resumes paused lane
```

## Monitors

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

### Custom external monitors (`script:`)

For external vendor monitors such as Sentry or Cloudflare D1 (see [examples/monitors/README.md](./examples/monitors/README.md)), pass `script:`, non-secret `script-env:`, and runner-scoped `tool-secrets:`.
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

### Safe laptop wake catch-up

If your laptop sleeps through a scheduled GitHub Actions monitor, catch up safely after wake (pass `--workflow pulld-monitors.yml`, since `--workflow` defaults to `pulld-automations.yml` for legacy setups):

```bash
pulld monitors run --repo owner/repo --workflow pulld-monitors.yml --interval-hours 24 --dry-run
pulld monitors run --repo owner/repo --workflow pulld-monitors.yml --interval-hours 24
```

`pulld monitors run` dispatches only due workflows and records timestamps in `~/.local/state/pulld/monitors-catchup.json`.
To install automatic wake catch-up alongside your daemon service, pass `--with-catchup` to `pulld service install`.

Existing callers on `harlan-zw/pulld/.github/workflows/automations.yml@v0` continue to work without changes.
Use `monitors.yml@v0` for all new setups.
Additional portable scripts (`seo-review.ts`, `vitals-review.ts`, `d1-query-review.ts`, `perf-review.ts`, `daily-checkin.ts`, and `ci-watch.ts`) live in [examples/automations/](./examples/automations/); see [examples/monitors/](./examples/monitors/) and [Configure workflows](./docs/guides/workflows.md#automations-and-isolated-read-tools).

## Add Plane 2 GitHub Actions to a Repository

Preview setup with `pulld onboard owner/repo --relay-url <url> --dry-run`, then rerun without `--dry-run` to apply.
Or add `.github/workflows/pulld.yml` and set the `PULLD_RELAY_URL` and `PULLD_PUBLIC_KEY` repository variables:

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
      PULLD_LICENSE_KEY: ${{ secrets.PULLD_LICENSE_KEY }}
```

Optionally add `.pulld.yaml` on your default branch (see [Configure workflows](./docs/guides/workflows.md) for all fields):

```yaml
preset: balanced # strict | balanced | frugal | rapid
verify: pnpm check
prConformance: true
reviewers: [correctness, security]
```

## Features

- 🔐 **Zero credential upload and Plane 2 snapshot E2EE:** Local agent provider logins stay on your machine. On Plane 2 GitHub Actions runs, `PULLD_PUBLIC_KEY` seals snapshots with X25519 + AES-256-GCM. The relay cannot decrypt a sealed snapshot. It can read the rest of the job, including proposed patches.
- 🚀 Use the **public relay** for personal public repositories or [deploy your own](./relay/README.md) on Cloudflare.
- 🖥️ **Loopback local web UI:** Run `npx pulldemon ui` (`127.0.0.1:4319`) to inspect lanes, agent providers, recent jobs, and pause or resume work live.
- 🚦 **Execution lanes and capacity caps:** Separate `lanes.review` from `lanes.patch` with `maxConcurrency`, `maxJobsPerDay`, and `minPriorityWhenDegraded`, controlled via `pulld status`, `pause`, and `resume`.
- 🛡️ **Hardened OS background service:** `pulld service install` sets up `systemd --user` + per-job `bwrap` on Linux, or `launchd` + Seatbelt on macOS. On a Mac, the service reviews only pull requests from forks. For every other job, run the daemon with `--sandbox docker`.
- 🔁 Pulldemon can switch to another ready agent provider when one hits a **rate limit**.
- 📜 **Base-branch policy:** Reads presets, reviewers, and protected paths from `.pulld.yaml` on the base branch so pull requests cannot weaken their own rules.
- ⏱️ **Zero-token monitors:** Built-in monitors (`ci-review`, `dependency-updates`, `eval-review`, `security-audit`), custom `script:` monitors with runner-scoped `tool-secrets:`, and safe laptop wake catch-up (`pulld monitors run`).
- 📡 **Live throttled progress:** Updates the pull request comment and Check Run without spamming GitHub.

## Free under MIT. One optional link.

Reviews, monitors and the dashboard are free under [MIT](./LICENSE.md).
Your agent provider may charge for usage.
Each review summary links to [Pulldemon](https://pulld.dev) once. Inline findings stay free of promotional links.

An optional one-time key removes the promotional link. The automated review disclosure stays visible.
[Buy the key for US$49](https://pulld.dev/#license) plus applicable tax.

If you have a key, set `PULLD_LICENSE_KEY` where you publish reviews.
Use a GitHub Actions secret for workflows or a local environment variable for `review --post`.
Pulldemon verifies the signature offline. Never commit a key.

## Guides

| Guide | Covers |
| --- | --- |
| [Run your first review](./docs/first-review.md) | Review a local change. |
| [Connect GitHub](./docs/guides/connect-github.md) | Get a review on every pull request. |
| [Run Pulldemon in GitHub Actions](./docs/guides/github-ci-bridge.md) | OIDC trust flow and fork-safe reviews. |
| [Configure workflows](./docs/guides/workflows.md) | `.pulld.yaml` policy, state keys, and codemode scripts. |
| [Sandbox the Pulldemon daemon](./docs/guides/sandbox.md) | Threat model and Bubblewrap (`bwrap`) isolation. |
| [Operate Pulldemon](./docs/guides/operations.md) | Inspecting runs, pausing admission, and cancellation. |
| [Provider Compliance Guide](./COMPLIANCE.md) | Credential isolation and provider terms. |

## Reusable GitHub Actions (`@v0`)

| Workflow | Purpose | Example |
| --- | --- | --- |
| `harlan-zw/pulld/.github/workflows/pulld.yml@v0` | Reviews, comment commands, threads, and issues. | [pulld.yml](./examples/workflows/pulld.yml) |
| `harlan-zw/pulld/.github/workflows/run.yml@v0` | Same-repo jobs with queue priority and branch repair. | [pulld-review.yml](./examples/workflows/pulld-review.yml) |
| `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` | Zero-checkout fork review (`untrusted`, read-only outputs). | [pulld-commands.yml](./examples/workflows/pulld-commands.yml) |
| `harlan-zw/pulld/.github/workflows/monitors.yml@v0` | Scheduled GitHub-native monitors and `script:` external monitors with `verify` and `state-key`. | [pulld-monitors.yml](./examples/workflows/pulld-monitors.yml) |
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Deprecated compatibility alias for scheduled monitors (migrate new setups to `monitors.yml@v0`). | [pulld-automations.yml](./examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks that wake the daemon on failure. | [pulld-verify-release.yml](./examples/workflows/pulld-verify-release.yml) |

Fleet companions ([fleet automations](./examples/workflows/pulld-fleet-automations.yml), [fleet digest](./examples/workflows/pulld-fleet-digest.yml), [stack retarget](./examples/workflows/pulld-stack-retarget.yml)) live in [examples/workflows](./examples/workflows).

## CLI & API

Core commands: `pulld login`, `pulld init`, `pulld service`, `pulld ui`, `pulld relay deploy`, `pulld monitors run`, `pulld status`, `pulld pause`, `pulld resume`, `pulld review`, `pulld app create`, `pulld doctor`, `pulld start`, `pulld onboard <owner/repo>`, `pulld digest`, `pulld ps`, `pulld submit`, `pulld watch`, `pulld cancel`, `pulld collect`, `pulld eval`, `pulld tool`, and `pulld auth`.
Run `pulld --help` for flags.

Entry points: `pulldemon`, `pulldemon/presets`, `pulldemon/protocol`, `pulldemon/profile`, `pulldemon/daemon`, `pulldemon/drivers`, `pulldemon/publisher`, `pulldemon/github`, `pulldemon/tools`, `pulldemon/automation`, and `pulldemon/automations`.

## License

[MIT](./LICENSE.md)
