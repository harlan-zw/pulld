# Run your own relay

The relay is a small server that hands each review job to your machine.
Run your own for private or organization repositories, or to keep job details away from ours.

## Choose how GitHub connects

The code and the other guides call these two ways Plane 1 and Plane 2.

| Plane | Setup | What it runs |
| --- | --- | --- |
| **Plane 1: Zero-YAML reviews** | Private GitHub App + Cloudflare Relay (`relay.pulld.dev` or self-hosted) | Pull request reviews, comment commands, thread replies, and live status updates. Needs no workflow files in target repos. |
| **Plane 2: GitHub Actions** | Review action or reusable workflow (`@v0`) | Reviews with encrypted snapshots when configured. Full workflows also support verified patches, monitors and runner-only `tool-secrets`. |

For GitHub Actions reviews, live progress appears in `pulld / review` when a GitHub App creates the check run. The PR comment shows the initial status and final result.

## What our relay can read (Plane 2)

X25519 snapshot E2EE applies to GitHub Actions (Plane 2) runs (`pulld.yml@v0`, `monitors.yml@v0`, `run.yml@v0`, `verify-release.yml@v0`, and standalone `action.yml`).
When `PULLD_PUBLIC_KEY` (`pulld_pk_v1.<key>`) is set as a repository or organization variable (or passed via the `encryption-public-key` workflow input), the GitHub Actions runner seals repository snapshots before upload using ephemeral X25519 key agreement, HKDF-SHA256, and AES-256-GCM authenticated encryption bound to job context (AAD).

- Your private key (`~/.config/pulld/e2ee.key`, `0600`) stays on your local machine and is blocked from agent sandboxes.
- `https://relay.pulld.dev` cannot decrypt Plane 2 snapshots or access your local agent provider logins.
- The relay can read the rest of each job. That includes the prompt, the pull request title, the changed file names, log lines, test output, review findings and any proposed patch, which contains code. It deletes a finished job after 24 hours.
- Plane 1 GitHub App webhook reviews inspect the pull request diff on the relay and GitHub side without snapshot E2EE. Use Plane 2 with `PULLD_PUBLIC_KEY` to encrypt snapshots. Host the relay yourself to keep every job off our relay.

## Deploy your relay

To run the relay inside your own Cloudflare account (Cloudflare Workers + Durable Objects), clone the repository and deploy in one command:

```bash
git clone https://github.com/harlan-zw/pulld.git
npx pulldemon relay deploy --dir ./pulld/relay --name pulld-relay --owners <your-github-login>
```

`pulldemon relay deploy` deploys the Cloudflare Worker from `--dir ./pulld/relay` (or `./relay` inside a checkout), generates and stores relay secrets, and writes `0600` credentials to `~/.config/pulld/daemon.env`.
Pass `--owners <github-login>` (or `--repos owner/repo`) to scope allowed callers, and pass `--dry-run` to preview the plan.

You can also deploy with one click:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harlan-zw/pulld/tree/main/relay)

## Private GitHub App (Plane 1)

For zero-YAML reviews on a self-hosted Plane 1 relay, register a private, least-privilege GitHub App with the manifest wizard:

```bash
pulld app create --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Optional flags:

- To register under a GitHub organization, pass `--org <org>`.
- To enable verified patches (`contents: write`), pass `--allow-patches`.
- To write `PULLD_APP_ID`, `PULLD_APP_PRIVATE_KEY`, and `PULLD_WEBHOOK_SECRET` via Wrangler, pass `--wrangler-dir ./relay`.
- To create the app before deploying the relay, pass `--skip-relay-check`.

Then initialize your profile, install the service or start the daemon, and run health checks.
Install Pulldemon first, so that the service has a fixed copy.

**On Ubuntu 24.04 and 26.04, `pulldemon service install` does not start the service yet.** It says "Installed", but the service stays down. Use the [example unit in the sandbox guide](sandbox.md#option-1-linux-bubblewrap-bwrap-systemd-user-service) there. Reviews from your terminal work.

```bash
npm install --global pulldemon
pulldemon init --relay https://pulld-relay.<your-subdomain>.workers.dev
pulldemon service install
pulldemon doctor --relay https://pulld-relay.<your-subdomain>.workers.dev
```

See the [sandbox guide](sandbox.md) and [pulld-daemon-bwrap.service](../../examples/sandbox/pulld-daemon-bwrap.service) for manual Linux or Docker sandbox setups.
