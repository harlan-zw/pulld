# Provider Compliance Guide

Pulldemon runs reviews through your own agent provider.
Choose a supported mode that matches your provider terms and repository trust boundary.

## Supported modes

| Mode | Configuration | Where credentials live | Best for |
| --- | --- | --- | --- |
| Your own API key | `OPENAI_API_KEY` for Codex or OpenCode, or `PULLD_HTTP_API_KEY` with `--driver http` | Your machine | Teams and public repositories |
| Local open-weight models | `--driver http` with `PULLD_HTTP_BASE_URL` and `PULLD_HTTP_MODEL` | Your machine (no cloud quota) | Offline or zero-cost local models |
| Daemon and relay | `relay-url` in the workflow, and `pulld start` on your machine | Your machine | Pull request reviews from CI, with no provider key in GitHub |

## How Pulldemon handles provider credentials

Pulldemon never reads, stores, extracts, or proxies provider OAuth tokens.
You authenticate directly with each official CLI on your own machine:

- Claude: `claude auth login`
- Codex: `codex login`
- Antigravity: `agy login`

With a relay, GitHub Actions sends each review job to the relay, and your daemon picks it up.
Your daemon runs the unmodified official CLI on your own machine and returns the review.
Your credentials stay on that machine. Pulldemon never offers your subscription to other programs as an API.

## Provider-specific guidance

### Claude and Claude Max

- Run the unmodified `claude` CLI on your own machine.
- Do not route Claude Max quota through `claude-agent-acp` or third-party harnesses; Anthropic excludes third-party harnesses from Max subscription quota.

### OpenAI Codex

- OpenAI documents CI/CD authentication at [learn.chatgpt.com/docs/auth/ci-cd-auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth) for private repositories only.
- Keep a personal Codex login on your own machine. Never put `auth.json` in a repository or a GitHub secret.
- For public repositories or shared team CI, use an API key (`OPENAI_API_KEY`).

### Google Antigravity (`agy`)

- Review the terms at [antigravity.google/terms](https://antigravity.google/terms) before automating headless runs.
- Run only the unmodified headless `agy` CLI, on your own machine.
- Never put `agy` behind an API proxy.

## Public repositories and fork pull requests

Never grant `pull-requests: write` or expose provider secrets to a job that checks out untrusted fork code.
Use the fork-safe two-workflow pattern in [docs/guides/github-ci-bridge.md](./docs/guides/github-ci-bridge.md) so Stage 1 runs read-only and Stage 2 publishes verified artifacts with zero code checkout.
