# Provider Compliance Guide

Pulldemon runs reviews through your own agent provider.
Choose a supported mode that matches your provider terms and repository trust boundary.

## Supported modes

| Mode | Configuration | Where credentials live | Best for |
| --- | --- | --- | --- |
| Your own Claude Code login | `npx pulldemon review` on Linux or a Mac | Your machine (`~/.claude/.credentials.json`, or your Keychain on a Mac) | Your own changes, before or after you open a pull request |
| Your own ChatGPT login | `npx pulldemon review --driver codex` on Linux | Your machine (`~/.codex/auth.json`) | Your own changes, when you start the review yourself |
| Your own API key | `OPENAI_API_KEY` for Codex or OpenCode, or `PULLD_HTTP_API_KEY` with `--driver http` | Your machine | Teams and public repositories |
| Local open-weight models | `--driver http` with `PULLD_HTTP_BASE_URL` and `PULLD_HTTP_MODEL` | Your machine (no cloud quota) | Offline or zero-cost local models |
| Daemon and relay | `relay-url` in the workflow, and `pulld start` on your machine | Your machine | Pull request reviews from CI, with no provider key in GitHub |

## How Pulldemon handles provider credentials

Pulldemon never reads, copies, stores, prints or sends a login that a provider's program has saved.
You authenticate directly with each official CLI on your own machine:

- Claude: `claude auth login`
- Codex: `codex login`
- Antigravity: `agy login`

With a relay, GitHub Actions sends each review job to the relay, and your daemon picks it up.
Your daemon runs the unmodified official CLI on your own machine and returns the review.
Your credentials stay on that machine. Pulldemon never offers your subscription to other programs as an API.

## Your own Claude login in a local review

From 0.29.0, on Linux, WSL2 and macOS, `npx pulldemon review` runs the unmodified Claude Code program that you installed.
Claude Code uses the login that you already have. The review counts toward the limits of your plan.

**Whose changes.** Pulldemon uses your login only for your own edits and for pull requests that you opened. In your own profile, you can add other accounts, such as your own agent.
It never uses your login for a fork, in CI, or as root.
A pull request from a teammate or a bot needs an API key or a local model.

**When.** A model or an API key that you set up comes first. Pulldemon uses your Claude login only when you set up neither, or when you name it with `--driver claude`.
If your model or key is not ready, the review stops. Your code does not go to Claude instead.
A repository cannot choose your login. `agent: claude` in a `.pulld.yaml` does nothing here.

**What enters the sandbox on Linux.** From your Claude folder, only the login file enters. Your settings and transcripts stay outside.
The file is writable, because Claude Code saves a new login there when the old one expires.
The folders on your `PATH` and the files of Claude Code itself enter too, read only. The rest of your home folder stays outside.

**What enters the sandbox on a Mac.** Claude Code keeps your login in the Keychain, and asks Apple's `security` program for it.
The sandbox lets that one program read the Keychain files. Nothing in the sandbox can change them.
When a login has expired, Claude Code renews it outside the sandbox, and the review runs once more.
If you set `CLAUDE_CODE_OAUTH_TOKEN`, Pulldemon hands that token to Claude Code and keeps the Keychain closed.
We have tested this with a made-up login only.

**What the reviewer can do.** It has three tools: read a file, search text and find files. It has no shell and no web access.
Two locks keep those tools away from the login: a path guard from Pulldemon, and a rule inside Claude Code.
Pulldemon tests the guard before every review. If the guard does not refuse a test path, Claude does not start.
A mention of a file in the prompt stays plain text.

**What remains.** Claude Code must hold your login to work. A flaw in that program could still expose it.
The same file can also hold logins for tools that you connected to Claude Code.
On a Mac, such a flaw is worse if it can start other programs. It could then reach other Keychain items that `security` may open.
If Claude Code on your machine saves a new login during a review, the two copies can clash. Pulldemon warns you, and `claude auth login` fixes it.
If you prefer to keep your login out of reviews, use an API key or a local model.
With `--unsafe-no-sandbox`, Claude Code runs with your full access. Pulldemon then uses your login for your own local edits only.

`pulldemon start` and the background service do not use this path.

## Your own ChatGPT login in a local review

From 0.29.0, on Linux, `npx pulldemon review --driver codex` runs the unmodified Codex program that you installed.
Codex uses the login that you already have. The review counts toward the limits of your ChatGPT plan.
The same rules decide whose changes may use it: your own, never a fork, never in CI, never as root.

**When it is used.** Only for a review that you start yourself. OpenAI asks for an API key when a program runs Codex on its own.
If Claude Code is installed but not ready, the review stops. Your code does not go to Codex instead, unless you add `--driver codex`.
If Pulldemon finds no Claude Code and no Claude login file, it uses Codex. It first says that your code goes to OpenAI.

**Where the login stays.** Codex runs outside the Pulldemon sandbox and keeps its own login. No login enters a sandbox.
OpenAI documents that `codex exec` [reuses your saved login](https://learn.chatgpt.com/docs/non-interactive-mode#authenticate-in-automation).

**What the reviewer can do.** Codex reads files with shell commands. Those commands run in the Codex sandbox.
They can read the review files, the Codex program and system programs. They cannot change files, use the network, or see your home folder.
Pulldemon turns off web search, apps, plugins, hooks, the browser and other agents. It ignores your saved command rules, and a pull request cannot pull in your Codex skills.

**How we check.** Before every review, a test command runs in the Codex sandbox.
If it can see your login, change files or use your network, Codex does not start.
Codex also stops when it does not know one of the settings that Pulldemon needs. Then update Codex.

**One at a time.** OpenAI says not to share one login file between jobs that run at the same time. A second review waits until Codex has ended.
When you stop a review, or it crashes, Codex stops too.

**What remains.** Codex must hold your login to work. A flaw in that program could still expose it.
Codex also adds your personal `~/.codex/AGENTS.md` to the review. It has no setting to leave that file out.

## Provider-specific guidance

### Claude and Claude Max

- Run the unmodified `claude` CLI on your own machine.
- Do not route Claude Max quota through `claude-agent-acp` or third-party harnesses; Anthropic excludes third-party harnesses from Max subscription quota.

### OpenAI Codex

- OpenAI documents CI/CD authentication at [learn.chatgpt.com/docs/auth/ci-cd-auth](https://learn.chatgpt.com/docs/auth/ci-cd-auth) for private repositories only.
- For your own changes on your own machine, `npx pulldemon review --driver codex` can use your ChatGPT login. See the section above.
- Keep a personal Codex login on your own machine. Never put `auth.json` in a repository or a GitHub secret.
- For public repositories or shared team CI, use an API key (`OPENAI_API_KEY`).

### Google Antigravity (`agy`)

- Review the terms at [antigravity.google/terms](https://antigravity.google/terms) before automating headless runs.
- Run only the unmodified headless `agy` CLI, on your own machine.
- Never put `agy` behind an API proxy.

## Public repositories and fork pull requests

Never grant `pull-requests: write` or expose provider secrets to a job that checks out untrusted fork code.
Use the fork-safe two-workflow pattern in [docs/guides/github-ci-bridge.md](./docs/guides/github-ci-bridge.md) so Stage 1 runs read-only and Stage 2 publishes verified artifacts with zero code checkout.
