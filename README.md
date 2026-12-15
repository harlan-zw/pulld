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

Pulld runs GitHub pull request reviews and reactive workflows through your own local `claude`, `codex`, `opencode`, `agy`, or `ollama` logins.

Your agent provider credentials stay on your machine.
You upload no API keys to GitHub secrets or any remote relay.
An outbound daemon runs work inside an OS sandbox with no open ports and no SaaS lock-in.

## 60-Second Quickstart (Zero Infra)

Start with the default public relay (`https://relay.pulld.dev`) in three commands.
Requires Node.js 24+ and at least one signed-in local agent provider CLI.

### 1. Sign in and generate your E2EE keypair

```bash
npx pulldemon login
```

`pulldemon login` opens GitHub OAuth against `https://relay.pulld.dev`.
It writes `0600` daemon credentials to `~/.config/pulld/daemon.env`.
It also creates a `0600` X25519 keypair at `~/.config/pulld/e2ee.key` and prints your `PULLD_PUBLIC_KEY`.
Add `PULLD_PUBLIC_KEY` as a GitHub repository variable to encrypt Plane 2 GitHub Actions snapshots end to end.

### 2. Run guided setup and install the OS background service

```bash
npx pulldemon init
npx pulldemon service install
```

`pulldemon init` configures `~/.config/pulld/profile.yaml` for `review-only`, `laptop`, or `server` mode.
It sets up separate `lanes.review` and `lanes.patch` budgets and lets you opt in to local craft skills (host-only skills are excluded automatically).

`pulldemon service install` registers a hardened background service for your OS:

- **macOS:** `launchd` user agent with Seatbelt sandboxing.
- **Linux:** `systemd --user` service with per-job Bubblewrap (`bwrap`) isolation.

To preview files before writing them, pass `--dry-run`.
To schedule safe laptop wake catch-up for monitors, pass `--with-catchup`.

### 3. Open the local dashboard

```bash
npx pulldemon ui
```

`pulldemon ui` opens a loopback-only dashboard at `http://127.0.0.1:4319` using a per-run bearer token in the URL fragment.
Inspect daemon connectivity, `review` and `patch` lane budgets, agent provider readiness, recent jobs, and your `PULLD_PUBLIC_KEY`, or pause and resume lanes live.

### Local-only branch review (no relay)

To review a local branch or pull request with no relay and no GitHub Actions, run:

```bash
pnpm add -g pulldemon
pulld doctor
pulld review --base main
pulld review --pr 42 --post
```

`pulld review` reads `.pulld.yaml` and trusted rule files (`REVIEW.md`, `AGENTS.md`, `CLAUDE.md`, `VISION.md`, `GLOSSARY.md`) from the base commit.
It runs your local agent provider inside your OS sandbox and prints the verdict and findings to stdout.
If Bubblewrap is unavailable on your host, install it or pass `--unsafe-no-sandbox`.

## How it works

<p align="center">
  <a href="https://pulld.dev/#how-it-works">
    <img src="./website/public/brand/github-how-it-works.png" alt="How Pulldemon works: GitHub PR sends OIDC and diff to your Cloudflare Relay with zero CI API keys, your machine dials out over outbound WSS inside a bwrap sandbox running local claude, codex, or ollama, and findings return verified in CI." width="100%">
  </a>
</p>

Pulld separates fast reviews from sandboxed patch verification across two planes.

| Plane | Setup | What it runs |
| --- | --- | --- |
| **Plane 1: Zero-YAML reviews** | Private GitHub App + Cloudflare Relay (`relay.pulld.dev` or self-hosted) | Pull request reviews, `@pulld` commands, thread replies, and live status updates. Needs no workflow files in target repos. |
| **Plane 2: Verified patches and tools** | Reusable GitHub Actions workflow (`@v0`) | In-runner `verify` inside Bubblewrap, scheduled monitors, and `tool-secrets` kept off your daemon. |

For GitHub Actions reviews, live progress appears in `pulld / review` when a GitHub App creates the check run. The PR comment shows the initial status and final result.

## Zero-Knowledge E2EE and Self-Hosted Relay

### Zero-knowledge snapshots on `https://relay.pulld.dev` (Plane 2)

X25519 snapshot E2EE applies to GitHub Actions (Plane 2) runs (`pulld.yml@v0`, `monitors.yml@v0`, `run.yml@v0`, `verify-release.yml@v0`, and standalone `action.yml`).
When `PULLD_PUBLIC_KEY` (`pulld_pk_v1.<key>`) is set as a repository or organization variable (or passed via the `encryption-public-key` workflow input), the GitHub Actions runner seals repository snapshots before upload using ephemeral X25519 key agreement, HKDF-SHA256, and AES-256-GCM authenticated encryption bound to job context (AAD).

- Your private key (`~/.config/pulld/e2ee.key`, `0600`) stays on your local machine and is blocked from agent sandboxes.
- `https://relay.pulld.dev` routes opaque ciphertext for Plane 2 snapshots and cannot decrypt them or access your local agent provider logins.
- Plane 1 GitHub App webhook reviews inspect the pull request diff on the relay and GitHub side without snapshot E2EE. Use Plane 2 with `PULLD_PUBLIC_KEY` or a self-hosted relay when you want end-to-end encrypted snapshots or zero third-party diff visibility.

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

Pulld separates fast pull request reviews from patch and monitor runs using two execution lanes in `~/.config/pulld/profile.yaml`:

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
- **`eval-review`**: Tracks dismissed review findings and replays policy presets against historic pull requests.
- **`security-audit`**: Checks dependency security advisories and wakes an agent only when actionable findings appear.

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
Additional portable scripts (`seo-review.ts`, `vitals-review.ts`, `d1-query-review.ts`, `perf-review.ts`, `daily-checkin.ts`, and `ci-watch.ts`) live in [examples/automations/](./examples/automations/); see [examples/monitors/](./examples/monitors/) and [Configure workflows](./docs/guides/workflows.md#example-automation-scripts).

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
```

Optionally add `.pulld.yaml` on your default branch (see [Configure workflows](./docs/guides/workflows.md) for all fields):

```yaml
preset: balanced # strict | balanced | frugal | rapid
verify: pnpm check
prConformance: true
reviewers: [correctness, security]
```

## Features

- 🔐 **Zero credential upload and Plane 2 snapshot E2EE:** Local agent provider logins stay on your machine. On Plane 2 GitHub Actions runs, `PULLD_PUBLIC_KEY` seals snapshots with X25519 + AES-256-GCM so `relay.pulld.dev` routes ciphertext only.
- 🚀 **60-second setup or 1-command self-host:** Start immediately with `npx pulldemon login` on `relay.pulld.dev`, or clone `harlan-zw/pulld` and deploy your own Cloudflare Workers + Durable Objects relay with `npx pulldemon relay deploy --dir ./relay --owners <github-login>`.
- 🖥️ **Loopback local web UI:** Run `npx pulldemon ui` (`127.0.0.1:4319`) to inspect lanes, agent providers, recent jobs, and pause or resume work live.
- 🚦 **Execution lanes and capacity caps:** Separate `lanes.review` from `lanes.patch` with `maxConcurrency`, `maxJobsPerDay`, and `minPriorityWhenDegraded`, controlled via `pulld status`, `pause`, and `resume`.
- 🛡️ **Hardened OS background service:** `pulld service install` sets up `launchd` + Seatbelt on macOS or `systemd --user` + per-job `bwrap` on Linux.
- 🔁 **Multi-provider failover:** Rotates `claude`, `codex`, `opencode`, `agy`, and `ollama` automatically on rate limits.
- 📜 **Base-branch policy:** Reads presets, reviewers, and protected paths from `.pulld.yaml` on the base branch so pull requests cannot weaken their own rules.
- ⏱️ **Zero-token monitors:** Built-in monitors (`ci-review`, `dependency-updates`, `eval-review`, `security-audit`), custom `script:` monitors with runner-scoped `tool-secrets:`, and safe laptop wake catch-up (`pulld monitors run`).
- 📡 **Live throttled progress:** Updates the pull request comment and Check Run without spamming GitHub.

## White-Labeling and Offline License Keys

Pull request review summaries include one attribution line by default (`Reviewed locally via pulldemon`).

If you have a Pro or Team license key, set `PULLD_LICENSE_KEY` (or `licenseKey` in `.pulld.yaml` or `profile.yaml`).
Pulld verifies `pulld_lic_v1.<payload>.<sig>` tokens offline with Ed25519 and makes zero network calls.
A valid key hides the default line or shows your signed `customFooter`.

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
