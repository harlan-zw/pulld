<h1 align="center">pulld</h1>

<p align="center">
Self-hosted, zero-API-key, agent-agnostic pull request daemon for GitHub.
</p>

<p align="center">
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

Most AI pull request review tools require a hosted SaaS subscription, provider API keys stored in GitHub secrets, or lock-in to one model.

Pulld keeps your local `claude`, `codex`, and `opencode` logins on your own machine behind an outbound daemon.
Zero credentials leave your laptop or home server.
No API keys are uploaded to GitHub secrets or any third-party relay.

## 30-Second Local Review (Zero Cloud Setup)

Install `pulldemon` and review any local branch or pull request immediately with zero Cloudflare Relay and zero GitHub Actions:

```bash
pnpm add -g pulldemon
pulld doctor
pulld review --base main
```

Review a GitHub pull request directly and optionally post the canonical summary comment:

```bash
pulld review --pr 42
pulld review --pr 42 --post
```

`pulld review` reads `.pulld.yaml` and trusted repository rule files (`REVIEW.md`, `AGENTS.md`, `CLAUDE.md`, `VISION.md`, `GLOSSARY.md`), invokes your signed-in local agent provider, and prints the canonical W·C·E verdict and findings to stdout.

## Two-Plane Architecture

Pulld scales from local CLI reviews to full GitHub automation using two planes.

| Plane | Setup | What It Runs |
| --- | --- | --- |
| **Plane 1: Zero-YAML Reviews** | Self-hosted GitHub App + Cloudflare Relay | Pull request reviews, `@pulld` commands, thread replies, and live throttled status updates with zero workflow files in target repos. |
| **Plane 2: Verified Patches & Tools** | Reusable GitHub Actions workflow (`@v0`) | In-runner patch verification (`verify` inside Bubblewrap), scheduled maintenance, and isolated `tool-secrets` kept off the daemon. |

You choose your relay host:

- **1-click Cloudflare deploy (recommended):** Deploy your own private Worker in 30 seconds:

  [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harlan-zw/pulld/tree/main/relay)

- **Optional universal relay:** Point `pulld start` and your GitHub App at `https://relay.pulld.dev` if you prefer not to host a Worker yourself. Your agent credentials still stay on your machine.

## 60-Second Self-Hosted GitHub App Setup (Plane 1)

Create a private, least-privilege GitHub App pointed at your relay using GitHub's App Manifest flow:

```bash
pulld app create --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Pass `--org <org>` to register under a GitHub organization, `--allow-patches` if you also want `contents: write`, or `--wrangler-dir ./relay` to pipe `PULLD_APP_ID`, `PULLD_APP_PRIVATE_KEY`, and `PULLD_WEBHOOK_SECRET` directly into Wrangler secrets.

Then start your sandboxed daemon and verify health:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld start
pulld doctor --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Wrap `pulld start` in Bubblewrap or Docker so agent CLIs cannot see host files (see [Sandbox guide](./docs/guides/sandbox.md) and [pulld-daemon-bwrap.service](./examples/sandbox/pulld-daemon-bwrap.service)).

## Features

- 🔐 **Zero credential upload:** Local CLI logins stay on your machine. GitHub Actions authenticates to your relay over short-lived OIDC tokens (`id-token: write`).
- ⚡ **30-second local review:** Run `pulld review` on any branch or pull request with zero cloud infrastructure.
- 🛠️ **60-second GitHub App Manifest CLI:** Run `pulld app create` to mint a private, least-privilege GitHub App and wire Wrangler secrets automatically.
- 🩺 **Instant diagnostics:** Run `pulld doctor` to verify Node.js 24+, signed-in drivers, OS sandbox readiness, and relay `/health`.
- 🔁 **Multi-provider failover:** Rotates `claude`, `codex`, and `opencode` automatically on rate limits.
- 🛡️ **Local sandboxing:** Isolates agent runs on your machine and verifies proposed patches inside Bubblewrap before publishing.
- 📡 **Live throttled PR progress:** Streams compact status updates (`Claimed by claude · 14 tool calls · 28s`) into the PR status comment and Check Run without spamming the GitHub API.
- 📜 **Base-branch policy:** Reads presets, reviewers, and protected paths from `.pulld.yaml` on the base branch.
- ⏱️ **Scheduled automations & isolated tools:** Runs zero-token pre-flight gates and brokered read tools (CI logs, deps, Sentry) with `tool-secrets` kept off the daemon.

## Add Plane 2 GitHub Actions to a Repository

Preview setup with `pulld onboard owner/repo --relay-url <url> --dry-run` (rerun without `--dry-run` to apply), or add `.github/workflows/pulld.yml` with repository variable `PULLD_RELAY_URL`:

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

## White-Labeling & Offline License Keys

By default, pull request review summaries include a single attribution line (`Reviewed locally via pulldemon`).

If you hold a Pro or Team license key, set `PULLD_LICENSE_KEY` in your environment (or `licenseKey` in `.pulld.yaml` or `~/.config/pulld/profile.yaml`).
Pulld verifies `pulld_lic_v1.<payload>.<sig>` tokens completely offline using Ed25519 with zero phone-home requests, suppressing the default attribution line or replacing it with your signed `customFooter`.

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

Core commands: `pulld review`, `pulld app create`, `pulld doctor`, `pulld init`, `pulld start`, `pulld auth`, `pulld onboard <owner/repo>`, `pulld digest`, `pulld ps`, `pulld submit`, `pulld watch`, `pulld cancel`, `pulld collect`, and `pulld tool`. Run `pulld --help` for flags.

Entry points: `pulldemon`, `pulldemon/presets`, `pulldemon/protocol`, `pulldemon/profile`, `pulldemon/daemon`, `pulldemon/drivers`, `pulldemon/publisher`, `pulldemon/github`, `pulldemon/tools`, and `pulldemon/automation`.

## License

[MIT](./LICENSE.md)
