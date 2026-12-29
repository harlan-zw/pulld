# Connect GitHub

Get a review on every pull request, posted by GitHub Actions and written by the model on your machine.

[Review a local change](../first-review.md) first, so that you know your provider works.

On a Mac, the background service cannot use a Claude login, Codex or Antigravity. It needs OpenCode with an API key, or a model on your machine. We have not tested this service on a Mac.

For automatic reviews, use a public repository you own personally.
Run these commands from its checkout with the same provider settings as your local review.
For private or organization repositories, [run your own relay](self-host.md).

## 1. Set up your machine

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
If you already have a profile, check its [lane settings](operations.md#set-lanes-and-capacity).
Plain `init` now writes only the profile.
For the full workflow, use `init --with-workflow` instead.

## 2. Start the service

The service needs an API key or a model on your machine. In its default sandbox, it cannot use your Claude or ChatGPT login.

Add your provider settings to `~/.config/pulld/daemon.env` before installing the service.
Keep the existing login entries and file permissions (`0600`).
Use plain `KEY=VALUE` lines without `export`. For the Ollama example, add these lines with your model name.

```dotenv
PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
PULLD_HTTP_MODEL=qwen2.5-coder:32b
```

Install Pulldemon first, so that the service has a fixed copy.
If npm stops with `EACCES`, follow [npm's own guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally).

```bash
npm install --global pulldemon
pulldemon service install
pulldemon status
```

If npm says `EACCES`, run these instead:

```bash
npm install --global --prefix ~/.local pulldemon
~/.local/bin/pulldemon service install
```

Check that the daemon connects to the relay and your provider is ready.
The service uses `systemd --user` on Linux.
Keep this machine and your provider online for automatic reviews.

### If you set up the service earlier

An older service can start a copy from npx or from a project. Check yours:

```bash
npx pulldemon@latest doctor
```

If `doctor` names the background service, run the commands that it prints. They keep your settings in `~/.config/pulld`.

- A service from npx keeps running, until npm cleans its cache.
- A service from a project stops at its next start.

## 3. Preview and apply the workflow

Replace `owner/repo` with your repository. The preview makes no GitHub requests or file changes.

```bash
npx pulldemon onboard owner/repo --review-only --dir . --dry-run
```

Check the repository name, relay URL and public key.
Applying the plan sets the `PULLD_RELAY_URL` and `PULLD_PUBLIC_KEY` repository variables.
It writes one local workflow. It stops if a different workflow already exists at that path.

Both commands list files that look costly to get wrong, such as login or payment code.
In a terminal, the second command also reads your last 60 merges and shows how you merge.
This setup writes no `.pulld.yaml`, so it only prints what it found. Read [what setup asks](workflows.md#what-setup-asks).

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
| `pulld:ready` | No problem is left, nothing asks a person to look, and CI passed. |
| `pulld:needs-review` | A person must look first, or Pulldemon could not confirm that CI passed. The comment says why. |
| `pulld:blocked` | Pulldemon found a blocker, recommended dismissal or saw a failed check. |
| `pulld:working` | Pulldemon is reviewing, repairing or waiting for CI. |

The label, the check and the first line of the comment say the same.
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

## Update your service copy

The service keeps its copy until you update it. Run both commands for each update:

```bash
npm install --global pulldemon@latest
pulldemon service install --force
```

The second command writes a new service file and restarts the service. Add the options that you used the first time, such as `--with-catchup`.

For the first day after a release, pnpm 11 and newer can install an older version. To get the new one at once, name it: `pnpm add --global pulldemon@0.29.0`.

## Next steps

- [Configure workflows](workflows.md) for `.pulld.yaml`, presets, fork reviews, and plugins.
- [Run Pulldemon in GitHub Actions](github-ci-bridge.md) for reusable workflows and fleet helpers.
- [Sandbox the Pulldemon Daemon](sandbox.md) to isolate `pulld start` with Bubblewrap or Docker.
