# Vision

Pulld runs pull request reviews and reactive GitHub workflows using your own local agent provider.

Optimize for operator control, strict trust boundaries, and zero vendor lock-in.
Never upload personal provider credentials, OAuth tokens, or API keys to remote relays or GitHub secrets.

## Two-Plane Architecture

Pulld separates lightweight review dispatch from sandboxed patch verification across two planes.

- **Plane 1 (Zero-YAML Reviews):** A private self-hosted GitHub App delivers webhook events to your Cloudflare Relay (or the optional universal relay at `relay.pulld.dev`). Your local daemon runs the review using your local CLI logins and publishes structured findings directly to GitHub.
- **Plane 2 (Verified Patches & Isolated Tools):** GitHub Actions authenticates to your relay with short-lived OIDC tokens, runs `verify` commands inside Bubblewrap, and keeps `tool-secrets` inside the runner so repository secrets never reach the daemon.

## What belongs

- Zero-infrastructure local reviews (`pulld review`) and 60-second self-hosted GitHub App onboarding (`pulld app create`, `pulld doctor`).
- Typed workflow planning, gated pull request reviews, finding deduplication, live throttled progress updates, and sandboxed proof execution.
- Local CLI bridges (`claude`, `codex`, `opencode`) with clean credential isolation and automatic rate-limit failover.
- Zero-phone-home offline Ed25519 license verification (`PULLD_LICENSE_KEY`) for optional white-labeling.
- Lean, zero-bloat runtime modules and clear entry points under `src/` and `relay/`.

## What to reject

- Letting repository configuration execute arbitrary shell commands, JavaScript, or unallowlisted actions.
- Uploading personal OAuth tokens or provider API keys to remote relays or GitHub Actions secrets.
- Running untrusted pull request code unsandboxed on local hosts.
- Vendor lock-in to a single hosted model, proprietary review SaaS, or phone-home license server.
- Expanding a workflow or preset beyond its operator repository policy.
- Heavy runtime dependencies or opaque prompt frameworks that hide what the agent provider sends and receives.
