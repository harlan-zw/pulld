# Provider Compliance Guide

Pulldemon runs reviews through your own agent provider.
Choose a supported mode that matches your provider terms and repository trust boundary.

## Supported zero-risk modes

| Mode | Configuration | Where credentials live | Best for |
| --- | --- | --- | --- |
| Your own Claude Code login | `npx pulldemon review` on Linux | Your machine (`~/.claude/.credentials.json`) | Your own changes, before or after you open a pull request |
| BYO API key | `provider: http` | GitHub Actions secret (`PULLD_API_KEY`) | Teams and public repositories |
| Local open-weight models | `ollama` (direct or `relay-mode: chat`) | Local machine (no cloud quota) | Offline or zero-cost local models |
| Job-Dispatch relay | `relay-url` + `relay-mode: job` | Local machine inside official CLIs | Personal subscriptions running reviews from CI |
| Single-user Claude CLI in Actions | `provider: claude` + `CLAUDE_CODE_OAUTH_TOKEN` | GitHub Actions secret from `claude setup-token` | Single-user repositories using Anthropic's documented token flow |

## How Pulldemon handles provider credentials

Pulldemon never reads, copies, stores, prints or sends a provider login.
You authenticate directly with each official CLI on your own machine:

- Claude: `claude auth login`
- Codex: `codex login`
- Antigravity: `agy login`

In `relay-mode: job` (the default when `relay-url` is set), GitHub Actions sends one review job payload to `/v1/jobs/review`.
Your local bridge invokes the unmodified official CLI on your own machine and returns only the verified review report.
Your credentials stay local, and Pulldemon never exposes an OpenAI-compatible proxy over consumer subscriptions.

Reserve `relay-mode: chat` (`/v1/chat/completions`) for local open-weight servers such as Ollama or paid API endpoints.

## Your own Claude login in a local review

On Linux, `npx pulldemon review` runs the unmodified Claude Code program that you installed.
Claude Code uses the login that you already have. The review counts toward the limits of your plan.

**Whose changes.** Pulldemon uses your login only for your own edits, for pull requests that you opened, and for accounts that you list in your own profile.
It never uses your login for a fork, in CI, or as root.
A pull request from a teammate or a bot needs an API key or a local model.

**What enters the sandbox.** The login file enters alone. Your settings, transcripts and other files stay outside.
The file is writable, because Claude Code saves a new login there when the old one expires.

**What the reviewer can do.** It has three tools: read a file, search text and find files. It has no shell and no web access.
Two locks keep those tools away from the login: a path guard from Pulldemon, and a rule inside Claude Code.
Pulldemon tests the guard before every review. If the guard does not refuse a test path, Claude does not start.

**What remains.** Claude Code must hold your login to work. A flaw in that program could still expose it.
The same file can also hold logins for tools that you connected to Claude Code.
If you prefer to keep your login out of reviews, use an API key or a local model.

`pulldemon start` and the background service do not use this path.

## Your own ChatGPT login in a local review

On Linux, `npx pulldemon review --driver codex` runs the unmodified Codex program that you installed.
Codex uses the login that you already have. The review counts toward the limits of your ChatGPT plan.
The same rules decide whose changes may use it: your own, never a fork, never in CI, never as root.

**When it is used.** Only for a review that you start yourself. OpenAI asks for an API key when a program runs Codex on its own.

**Where the login stays.** Codex runs outside the Pulldemon sandbox and keeps its own login. No login enters a sandbox.
OpenAI documents that `codex exec` [reuses your saved login](https://learn.chatgpt.com/docs/non-interactive-mode#authenticate-in-automation).

**What the reviewer can do.** Codex reads files with shell commands. Those commands run in the Codex sandbox.
They can read the review files and system programs. They cannot change files, use the network, or see your home folder.
Pulldemon turns off web search, apps, plugins, hooks, the browser and other agents. It ignores your saved command rules.

**How we check.** Before every review, a test command runs in the Codex sandbox.
If it can see your login, change files or use your network, Codex does not start.

**One at a time.** OpenAI says not to share one login file between jobs that run at the same time. A second review waits.

**What remains.** Codex must hold your login to work. A flaw in that program could still expose it.
Codex also adds your personal `~/.codex/AGENTS.md` to the review. It has no setting to leave that file out.

## Provider-specific guidance

### Claude and Claude Max

- Run the unmodified `claude` CLI directly (through `npx pulldemon review` on Linux, via Job-Dispatch on your machine or single-user `CLAUDE_CODE_OAUTH_TOKEN` created with `claude setup-token`).
- Do not route Claude Max quota through `claude-agent-acp` or third-party harnesses; Anthropic excludes third-party harnesses from Max subscription quota.
- Keep `CLAUDE_CODE_OAUTH_TOKEN` limited to your own single-user repositories.

### OpenAI Codex

- OpenAI documents CI/CD authentication at [learn.chatgpt.com/docs/auth/ci-cd-auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth) for private repositories only.
- For your own changes on your own machine, `npx pulldemon review --driver codex` can use your ChatGPT login. See the section above.
- When using a personal Codex login for other jobs, prefer Job-Dispatch (`relay-mode: job`) so `auth.json` stays on your own machine and jobs run serially.
- For public repositories or shared team CI, use a standard API key (`provider: http`).

### Google Antigravity (`agy`)

- Review the terms at [antigravity.google/terms](https://antigravity.google/terms) before automating headless runs.
- Run only the unmodified headless `agy` CLI through Job-Dispatch (`relay-mode: job`).
- Never expose `agy` behind a raw `/v1/chat/completions` proxy (`relay-mode: chat`).

## Public repositories and fork pull requests

Never grant `pull-requests: write` or expose provider secrets to a job that checks out untrusted fork code.
Use the fork-safe two-workflow pattern in [docs/guides/github-ci-bridge.md](./docs/guides/github-ci-bridge.md) so Stage 1 runs read-only and Stage 2 publishes verified artifacts with zero code checkout.
