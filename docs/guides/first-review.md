# Run your first review

## Ask your coding agent

From your project, install the [review skill](../../skills/pulld-review/SKILL.md).

```bash
npx skills add harlan-zw/pulld --skill pulld-review
```

Start a new chat in the project and ask for a review.

> Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.

The skill checks staged and unstaged edits to tracked files. Your provider receives the diff and review context.
If setup is missing, the agent can preview your edits in chat without a Pulldemon verdict.
Neither path posts to GitHub.

## Review a local change

Use Node.js 24+ and a Git checkout with changes.
Install Bubblewrap on Linux or use Seatbelt on macOS.
You can review a local change without GitHub, a daemon or a relay.

On Linux and macOS, you can use the Claude Code login that you already have. You need no API key.

```bash
claude auth login
npx pulldemon review
```

Skip the first command if you are signed in. The review counts toward the limits of your Claude plan.
Pulldemon finds Claude Code from its own installer, npm, nvm or fnm.
The reviewer's tools cannot read the login.
If you also set up a local model or an API key, Pulldemon uses that first. To choose Claude, add `--driver claude`.
Read [how Pulldemon handles your login](../../COMPLIANCE.md#your-own-claude-login-in-a-local-review) before you use it.

### On a Mac

We have tested a Claude login on macOS 15 and 26 with a made-up login. Nobody has confirmed a real one yet.
Run this one command. It asks Claude Code for your login inside the sandbox, and it does not use your plan.

```bash
npx pulldemon doctor
```

Then [tell us what it says](https://github.com/harlan-zw/pulld/issues). The output holds no login.

Over SSH, macOS keeps your Keychain locked. Run `security unlock-keychain` first.
You can also use a token. Claude Code makes it and does not save it. It lasts one year.

```bash
claude setup-token
export CLAUDE_CODE_OAUTH_TOKEN=<your token>
```

With a token, the sandbox does not open your Keychain at all.

### On Windows

Pulldemon does not run on Windows itself. Use WSL2, and install Node.js, Git, Bubblewrap and Claude Code inside it.
We have tested Ubuntu 24.04 in WSL2 with a made-up login. We have not tested a real login, or a repository under `/mnt/c`.

### With a local model or an API key

For a local model, start Ollama and use the name of an installed model.

```bash
export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
export PULLD_HTTP_MODEL=qwen2.5-coder:32b
```

For sandboxed Codex or OpenCode, install the CLI and set a local provider key such as `OPENAI_API_KEY`.
Their CLI logins alone won't work yet.

For Codex, `CODEX_API_KEY` takes precedence over `OPENAI_API_KEY`.
`doctor` checks the CLI and local configuration. The first review checks provider access.
If Codex rejects the key, check that key and model access.
If you have configured OpenCode, you can choose it with `npx pulldemon review --driver opencode`.

From the checkout, check your sandbox and agent provider. Then run the review.

```bash
npx pulldemon doctor
npx pulldemon review
```

To select Ollama explicitly, use `npx pulldemon review --driver http`.
If your diff exceeds 64,000 characters, use a CLI agent provider.
Your agent provider receives the diff and review context.
Pulldemon prints a verdict and findings in your terminal.

Pulldemon compares your branch commits with the base branch.
For a committed change, Pulldemon reads tracked files from the reviewed commit and excludes your local edits.
For a range such as `main..feature`, Pulldemon reads files from the commit at the right end.
If the branch diff is empty, Pulldemon reviews staged and unstaged changes to tracked files.
Explicit ranges never include local edits.
Use `--base main` to choose the base branch explicitly.
Pulldemon reads `.pulld.yaml` and trusted rules from the base commit.
With `--json`, check `context` for `commit`, `working_tree` or `diff_only`.
If Pulldemon cannot prepare repository files, it sends only the diff and review context.
HTTP providers and reviews by pull request number or URL also use this smaller context.

If your checkout has no changes, review the latest commit in a repository with at least two commits.

```bash
npx pulldemon review --base HEAD~1
```

## Choose whose changes you review

Your Claude login and your API keys review your own changes. A local model reviews any change.

| Whose change | Claude login | API key | Local model |
| --- | --- | --- | --- |
| Your own edits, or a pull request you opened from a branch of the same repository | Yes | Yes | Yes |
| A pull request from an account in your `mine` list | Yes | Yes | Yes |
| A pull request from a teammate or a bot | No | Only after you turn it on | Yes |
| A pull request from a fork | Never | Only after you turn it on | Yes |

Change this in your own profile, `~/.config/pulld/profile.yaml`.
Pulldemon never reads these settings from a repository.

```yaml
# Accounts whose pull requests count as yours, such as your own agent.
mine: ['my-agent[bot]']
# Whose changes your API keys may also review.
allowKeyFor: [teammates, bots, forks]
```

On a public repository, Pulldemon ignores `mine`, because strangers can write the issues that an agent works from.
To accept that risk, add `mineOnPublicRepos: true`.
If an account in `mine` is renamed or deleted, remove it from the list. Someone else can take its name.

For a pull request, Pulldemon compares account ids with the account that is signed in to GitHub CLI.
An agent that opens pull requests from your own account counts as you. Give it its own account if strangers can steer it.
A pull request from a fork counts as a fork, also when the fork is yours.

For a local review, Pulldemon asks Git where each commit came from.
A commit counts as yours in these cases:

- You made it on this machine.
- It is on a branch of your main remote.
- It is on the main branch of the parent repository that you chose in GitHub CLI.

Your main remote is `origin`, or the only remote that you have.
Everything else counts as a fork, such as a pull request that you fetched or a branch from another remote.
Pulldemon then names the commit. If the work is all yours, run the command that it prints.
Git can lose the history of a commit, for example when you pick it onto another branch. The same command fixes that.
If you start your branches from another remote, such as `upstream/main`, trust that branch once:

```bash
git config --add pulldemon.mine upstream/main
```

If you clone a stranger's repository, its branches are on your main remote, so they count as yours.
A change that you apply and commit yourself counts as yours, also when someone else wrote it.
In both cases, use a local model if you do not trust the code.
Without the sandbox, Pulldemon spends a login or a key only on your own changes.

## Connect GitHub

For automatic reviews, use a public repository you own personally.
Run these commands from its checkout with the same provider settings as your local review.
For private or organization repositories, [deploy your own relay](../../relay/README.md).

### 1. Set up your machine

Sign in to the GitHub CLI with permission to set repository variables.
Use the repository owner's GitHub account for Pulldemon login.
Keep the default pool on `https://relay.pulld.dev`.

```bash
gh auth status
npx pulldemon login
npx pulldemon init --mode review-only
```

Login saves daemon credentials in `~/.config/pulld/daemon.env` and a snapshot key pair in `~/.config/pulld/e2ee.key`.
Keep both files private.

On a fresh setup, `init --mode review-only` writes `~/.config/pulld/profile.yaml` with the patch lane paused.
If you already have a profile, check its [lane settings](../../README.md#execution-lanes-and-capacity-controls).
Plain `init` now writes only the profile.
For the full workflow, use `init --with-workflow` instead.

### 2. Start the service

Add your provider settings to `~/.config/pulld/daemon.env` before installing the service.
Keep the existing login entries and file permissions (`0600`).
Use plain `KEY=VALUE` lines without `export`. For the Ollama example, add these lines with your model name.

```dotenv
PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
PULLD_HTTP_MODEL=qwen2.5-coder:32b
```

```bash
npx pulldemon service install
npx pulldemon status
```

Check that the daemon connects to the relay and your provider is ready.
The service uses `systemd --user` on Linux or `launchd` on macOS.
Keep this machine and your provider online for automatic reviews.

### 3. Preview and apply the workflow

Replace `owner/repo` with your repository. The preview makes no GitHub requests or file changes.

```bash
npx pulldemon onboard owner/repo --review-only --dir . --dry-run
```

Check the repository name, relay URL and public key.
Applying the plan sets the `PULLD_RELAY_URL` and `PULLD_PUBLIC_KEY` repository variables.
It writes one local workflow. It stops if a different workflow already exists at that path.

```bash
npx pulldemon onboard owner/repo --review-only --dir .
git add .github/workflows/pulld.yml
git diff --cached -- .github/workflows/pulld.yml
git commit -m "ci: review pull requests with Pulld" -- .github/workflows/pulld.yml
```

Push the branch and merge the workflow into your default branch.
Open a non-draft pull request from another branch in the same repository.
Check the Actions run and the review on the pull request.
If the review says **Waiting**, check `npx pulldemon status`.
When the daemon has a free slot, rerun the workflow on the latest commit.
Push a second change and check that Pulldemon updates the same review summary.

The workflow encrypts the snapshot before upload and allows only `post_review` output.
It skips forks, drafts, issue events, commands, patches and monitors.

GitHub Actions posts the review. Keep App signing keys out of generated pull request workflows.
If you switch publishers, start on a new pull request. Each publisher updates only its own summary.
Earlier summaries stay in the conversation as history.

For other workflows, see [Run Pulldemon in GitHub Actions](github-ci-bridge.md).

Reviews are free. An optional one-time key removes the promotional link and keeps the automated review disclosure.
If you have a key, add `PULLD_LICENSE_KEY` as a GitHub Actions secret.
Never commit the key or upload your agent provider credentials.

## Read the pull request list

Review-only setup skips labels.
The full workflow can label open, non-draft pull requests when it has write access to labels.

| Label | Meaning |
| --- | --- |
| `pulld:ready` | Pulldemon marked the current commit Ready and CI passed. |
| `pulld:needs-review` | Pulldemon marked the change Review or Delicate, or could not confirm that CI passed. |
| `pulld:blocked` | Pulldemon found a blocker, recommended dismissal or saw a failed check. |
| `pulld:working` | Pulldemon is reviewing, repairing or waiting for CI. |

Filter the list with `is:pr is:open label:"pulld:ready"`.
If you enable fork reviews separately, `pulld:review` requests a review.
Status labels never request a merge.

Pulldemon checks the current commit before it changes labels. A skipped new commit has no verdict.
The publishing identity needs label write access and read access to checks, commit statuses and branch rules.
The shared workflows keep their existing job permissions so older callers still run.
For private CI, grant these read permissions to your GitHub App or token.
Caller permissions alone cannot expand the shared job's token.
Pulldemon uses checks on GitHub's test merge commit when available. Otherwise it checks the branch commit.
Missing CI never counts as passing.
Pulldemon rechecks active CI every 30 seconds for up to four minutes after review.
If CI is missing or still running after that wait, Pulldemon sets `pulld:needs-review`.
If CI finishes later, rerun Pulldemon or enable automatic label updates.

## Refresh the label when CI finishes

If you use the full workflow, copy [pulld-refresh.yml](../../examples/workflows/pulld-refresh.yml) into `.github/workflows/` on the default branch.
Replace `Check` with the names of your CI workflows.
If a GitHub App publishes the review, set `app-id` to that App’s numeric ID.
Otherwise, leave it empty for `github-actions[bot]`.

Each completed CI run triggers one check of the current review and CI results.
For example, a successful rerun can change `pulld:blocked` to `pulld:ready` when only CI failed.
A review blocker keeps the blocked label even when CI passes.

The refresh requires an existing status label on an open, non-draft pull request from the same repository.
It skips `pulld:working` and reviews for a different commit or base.
It runs without a checkout, relay or agent. It never posts a comment or requests a merge.

## Check a pull request without another review

If the full workflow handles comments and publishes with your own GitHub App, a maintainer can mention the App on the pull request.
For an App named `your-app`, post `@your-app status`.
Pulldemon checks the current commit, the base branch, the review and CI once.
It replies with the commit, the verdict, the CI result and the next step.
It leaves labels, checks and the original review unchanged. It makes no agent call.

If the review still says Reviewing, Pulldemon checks the linked workflow run for cancellation.
If GitHub limits read access, Pulldemon reports what it could verify.
When a separate GitHub App publishes reviews, the shared workflow uses `PULLD_REVIEW_APP_ID` to identify its comments.

Use `@your-app configuration` for repository settings. On an issue, `@your-app status` still shows settings.

## Next steps

- [Configure workflows](workflows.md) for `.pulld.yaml`, presets, fork reviews, and plugins.
- [Run Pulldemon in GitHub Actions](github-ci-bridge.md) for reusable workflows and fleet helpers.
- [Sandbox the Pulldemon Daemon](sandbox.md) to isolate `pulld start` with Bubblewrap or Docker.
