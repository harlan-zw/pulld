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

Pulld runs GitHub pull request reviews through your own local `claude`, `codex`, or `opencode` logins.

Your credentials stay on your machine.
You upload no API keys to GitHub secrets or any remote relay.
An outbound daemon handles reviews without locking you to one model or hosted SaaS.

## How it works

<p align="center">
  <a href="https://pulld.dev/#how-it-works">
    <img src="./website/public/brand/github-how-it-works.png" alt="How Pulldemon works: GitHub PR sends OIDC and diff to your Cloudflare Relay with zero CI API keys, your machine dials out over outbound WSS inside a bwrap sandbox running local claude, codex, or ollama, and findings return verified in CI." width="100%">
  </a>
</p>

## Local Review (No Cloud Setup)

Install `pulldemon` and review a local branch or pull request with no Cloudflare Relay and no GitHub Actions:

```bash
pnpm add -g pulldemon
pulld doctor
pulld review --base main
```

Review a GitHub pull request, or add `--post` to publish the summary comment:

```bash
pulld review --pr 42
pulld review --pr 42 --post
```

`pulld review` loads `.pulld.yaml` and trusted rule files (`REVIEW.md`, `AGENTS.md`, `CLAUDE.md`, `VISION.md`, `GLOSSARY.md`) from the base commit.
It runs your signed-in local agent provider inside Bubblewrap and prints the verdict and findings to stdout.
If Bubblewrap is unavailable on your host, install it or pass `--unsafe-no-sandbox`.

## Two-Plane Architecture

Pulld separates fast reviews from sandboxed patch verification across two planes.

| Plane | Setup | What it runs |
| --- | --- | --- |
| **Plane 1: Zero-YAML reviews** | Private GitHub App + Plane 1 Cloudflare Relay | Pull request reviews, `@pulld` commands, thread replies, and live status updates. Needs no workflow files in target repos. |
| **Plane 2: Verified patches and tools** | Reusable GitHub Actions workflow (`@v0`) | In-runner `verify` inside Bubblewrap, scheduled automations, and `tool-secrets` kept off your daemon. |

Choose how to host your relay:

- **Self-hosted Cloudflare Worker (recommended):** Deploy your own private relay with one click:

  [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harlan-zw/pulld/tree/main/relay)

- **Optional hosted relay:** Point `pulld start` and your GitHub App at `https://relay.pulld.dev` if you skip self-hosting. Your agent provider logins still stay on your machine.

## Set Up a Private GitHub App (Plane 1)

First deploy a Plane 1 relay with `POST /webhooks/github` enabled.
Then run the App Manifest wizard to register a private, least-privilege GitHub App:

```bash
pulld app create --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Optional flags:

- To register under a GitHub organization, pass `--org <org>`.
- To enable verified patches (`contents: write`), pass `--allow-patches`.
- To write `PULLD_APP_ID`, `PULLD_APP_PRIVATE_KEY`, and `PULLD_WEBHOOK_SECRET` via Wrangler, pass `--wrangler-dir ./relay`.
- To create the app before deploying the relay, pass `--skip-relay-check`.

Next, start your daemon and check health:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld start
pulld doctor --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Run `pulld start` inside Bubblewrap or Docker so agent providers cannot read host files.
See [Sandbox guide](./docs/guides/sandbox.md) and [pulld-daemon-bwrap.service](./examples/sandbox/pulld-daemon-bwrap.service).

## Features

- 🔐 **Zero credential upload:** Local CLI logins stay on your machine. GitHub Actions signs in to your relay with short-lived OIDC tokens (`id-token: write`).
- ⚡ **Local-first review:** Run `pulld review` on any branch or pull request with no cloud setup.
- 🛠️ **GitHub App Manifest CLI:** Run `pulld app create` to register a private, least-privilege GitHub App and wire Wrangler secrets.
- 🩺 **Setup checks:** Run `pulld doctor` to check Node.js 24+, signed-in agent providers, OS sandbox support, and relay `/health`.
- 🔁 **Multi-provider failover:** Rotates `claude`, `codex`, and `opencode` automatically on rate limits.
- 🛡️ **Local sandboxing:** Isolates agent provider runs on your machine and verifies patches inside Bubblewrap before publishing.
- 📡 **Live throttled progress:** Updates the PR comment and Check Run (`Claimed by claude · 14 tool calls · 28s`) without spamming GitHub.
- 📜 **Base-branch policy:** Reads presets, reviewers, and protected paths from `.pulld.yaml` on the base branch.
- ⏱️ **Scheduled monitors and isolated tools:** Runs zero-token pre-flight gates and brokered read tools (CI logs, deps, package release notes, Sentry) with `tool-secrets` kept off your daemon.

## Add Plane 2 GitHub Actions to a Repository

Preview setup with `pulld onboard owner/repo --relay-url <url> --dry-run`, then rerun without `--dry-run` to apply.
Or add `.github/workflows/pulld.yml` and set the `PULLD_RELAY_URL` repository variable:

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

## White-Labeling and Offline License Keys

Pull request review summaries include one attribution line by default (`Reviewed locally via pulldemon`).

If you have a Pro or Team license key, set `PULLD_LICENSE_KEY` (or `licenseKey` in `.pulld.yaml` or `profile.yaml`).
Pulld verifies `pulld_lic_v1.<payload>.<sig>` tokens offline with Ed25519 and makes zero network calls.
A valid key hides the default line or shows your signed `customFooter`.

## Monitors

Run scheduled GitHub-native monitors through `harlan-zw/pulld/.github/workflows/monitors.yml@v0` with zero-token pre-flight gates and single-issue state tracking.
Generate `.github/workflows/pulld-monitors.yml` in one command with `pulld onboard`:

```bash
pulld onboard owner/repo --relay-url <url> --monitors ci-review,dependency-updates,eval-review --dir .
```

Or call `monitors.yml@v0` directly in a workflow:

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
      monitor: dependency-updates # or ci-review, eval-review, security-audit, custom
      verify: pnpm check
    secrets:
      app-private-key: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      github-token: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

`dependency-updates` opens stacked pull requests (minor and patch updates first, majors stacked on top) and reads npm and GitHub release notes via the `package-release-notes` tool.
`ci-review` skips waking the daemon when recent runs are green.

For external vendor monitors such as Sentry or Cloudflare D1 (see [examples/monitors/README.md](./examples/monitors/README.md)), pass `script:`, non-secret `script-env:`, and `tool-secrets:` so vendor tokens stay inside the runner and never reach your daemon:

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

Test custom tools locally with `SENTRY_AUTH_TOKEN` in `.env`: `pulld tool sentry-issue --issue-id 123 --local --tools examples/automations/sentry.ts --env-file .env`.

Existing callers on `harlan-zw/pulld/.github/workflows/automations.yml@v0` continue to work without changes; new setups should use `monitors.yml@v0`.
Additional portable scripts (`seo-review.ts`, `vitals-review.ts`, `d1-query-review.ts`, `perf-review.ts`, `daily-checkin.ts`, and `ci-watch.ts`) live in [examples/automations/](./examples/automations/); see [examples/monitors/](./examples/monitors/) and [Configure workflows](./docs/guides/workflows.md#example-automation-scripts).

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
| `harlan-zw/pulld/.github/workflows/automations.yml@v0` | Deprecated compatibility alias for scheduled routines (migrate new setups to `monitors.yml@v0`). | [pulld-automations.yml](./examples/workflows/pulld-automations.yml) |
| `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` | Post-release smoke checks that wake the daemon on failure. | [pulld-verify-release.yml](./examples/workflows/pulld-verify-release.yml) |

Fleet companions ([fleet automations](./examples/workflows/pulld-fleet-automations.yml), [fleet digest](./examples/workflows/pulld-fleet-digest.yml), [stack retarget](./examples/workflows/pulld-stack-retarget.yml)) live in [examples/workflows](./examples/workflows).

## CLI & API

Core commands: `pulld review`, `pulld app create`, `pulld doctor`, `pulld init`, `pulld start`, `pulld auth`, `pulld onboard <owner/repo>`, `pulld digest`, `pulld ps`, `pulld submit`, `pulld watch`, `pulld cancel`, `pulld collect`, and `pulld tool`. Run `pulld --help` for flags.

Entry points: `pulldemon`, `pulldemon/presets`, `pulldemon/protocol`, `pulldemon/profile`, `pulldemon/daemon`, `pulldemon/drivers`, `pulldemon/publisher`, `pulldemon/github`, `pulldemon/tools`, and `pulldemon/automation`.

## License

[MIT](./LICENSE.md)
