# Vision

Pulldemon runs pull request reviews and reactive GitHub workflows using your own local agent provider.

Optimize for operator control, strict trust boundaries, and zero vendor lock-in.
Never upload personal provider credentials, OAuth tokens, or API keys to remote relays or GitHub secrets.

## Two-Plane Architecture

Pulldemon separates fast review dispatch from sandboxed patch verification across two planes.

- **Plane 1, Zero-YAML reviews:** A private GitHub App sends webhook events to a Plane 1 Cloudflare Relay (self-hosted or `relay.pulld.dev`). Your local daemon runs the review with your local logins and posts structured findings to GitHub.
- **Plane 2, verified patches and tools:** GitHub Actions signs in to your relay with short-lived OIDC tokens. It runs `verify` inside Bubblewrap and keeps `tool-secrets` off your daemon.

## What belongs

- Local reviews (`pulld review`) with no cloud setup, plus private GitHub App setup (`pulld app create`, `pulld doctor`).
- Typed workflow planning, gated pull request reviews, finding deduplication, live throttled progress, and sandboxed proof runs.
- Local CLI agent providers (`claude`, `codex`, `opencode`) with credential isolation and automatic rate-limit failover.
- Offline Ed25519 license verification (`PULLD_LICENSE_KEY`) for optional white-labeling, with no network calls.
- Lean runtime modules and clear entry points under `src/` and `relay/`.

## What to reject

- Letting repository configuration run arbitrary shell commands, JavaScript, or unallowlisted actions.
- Uploading personal OAuth tokens or provider API keys to remote relays or GitHub Actions secrets.
- Running untrusted pull request code unsandboxed on local hosts.
- Lock-in to a single hosted model, proprietary review SaaS, or phone-home license server.
- Expanding a workflow or preset beyond its operator repository policy.
- Heavy runtime dependencies or opaque prompt frameworks that hide what the agent provider sends and receives.
