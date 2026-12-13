# Run your first review

Set up Pulld in five steps with zero API keys on GitHub runners.
You need Node.js 24 or newer, one local agent CLI login, a Cloudflare account for the relay, and one GitHub repository.

## 1. Authenticate a local agent CLI

Install and sign in to at least one supported CLI (`claude`, `codex`, `agy`, or `opencode`).
Check that Pulld detects your local driver:

```bash
pulld auth
```

Pulld invokes your local CLI directly and never reads or uploads your OAuth tokens.

## 2. Deploy the Cloudflare relay

Deploy the Durable Object relay from `relay/` (see [relay/README.md](../../relay/README.md)).
Note the deployed Worker URL, such as `https://pulld-relay.<your-subdomain>.workers.dev`.

Configure two relay settings on the Worker:

- `PULLD_DAEMON_TOKEN`: Shared token used by your local daemon over outbound WebSocket.
- `PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`: GitHub Actions OIDC allowlist so workflows authenticate with short-lived OIDC JWTs and zero repository secrets.

## 3. Start the local daemon

Generate `~/.config/pulld/profile.yaml` and connect your daemon to the relay:

```bash
pulld init --relay https://pulld-relay.<your-subdomain>.workers.dev
export PULLD_DAEMON_TOKEN="<your-daemon-token>"
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Confirm your daemon is online from another terminal:

```bash
pulld ps --relay https://pulld-relay.<your-subdomain>.workers.dev
```

For production Linux hosts, run `pulld start` inside Bubblewrap using [Sandbox the Pulld Daemon](sandbox.md).

## 4. Add the zero-touch GitHub Actions workflow

1. In GitHub Settings, add the organization or repository variable `PULLD_RELAY_URL` with your relay Worker URL.
2. Add `.github/workflows/pulld.yml` to your repository (see [examples/workflows/pulld.yml](../../examples/workflows/pulld.yml)):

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
```

3. Optionally add `.pulld.yaml` on your default branch to choose review roles, ignored paths, and merge gates.

## 5. Trigger and inspect your first review

Open a non-draft pull request from a branch in the repository, or comment `@pulld review` on an open pull request.

1. GitHub Actions mints a short-lived OIDC token and dispatches the job to `PULLD_RELAY_URL`.
2. Pulld posts a live `Reviewing` status comment on the pull request while the daemon runs.
3. Your local daemon inspects the stripped snapshot, evaluates the diff, and sends structured proposals back to the runner.
4. Safe Outputs Publisher validates the proposals against `allowed-outputs` and replaces the placeholder with the final review.

Monitor or manage jobs from your terminal at any time:

```bash
pulld ps --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld watch <jobId> --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld cancel <jobId> --relay https://pulld-relay.<your-subdomain>.workers.dev
```

## Read the pull request list

Pulld creates these GitHub labels as needed for open, non-draft pull requests within the repository.
Fork reviews use the overview comment because fork pushes can skip automatic review.

| Label | Meaning |
| --- | --- |
| `pulld:ready` | Pulld marked the current commit Ready and CI passed. |
| `pulld:needs-review` | Pulld marked the change Review or Delicate, or could not read CI. |
| `pulld:blocked` | Pulld found a blocker, recommended dismissal or saw a failed check. |
| `pulld:working` | Pulld is reviewing, repairing or waiting for CI. |

Filter the list with `is:pr is:open label:"pulld:ready"`.
The separate `pulld:review` label requests a review. Status labels never request a merge.

Pulld checks the current commit before it changes labels. A skipped new commit has no verdict.
The publishing identity needs label write access and read access to checks, commit statuses and branch rules.
The shared workflows keep their existing job permissions so older callers still run.
For private CI, configure the Pulld GitHub App or a token with these reads.
Caller permissions alone cannot expand the shared job's token.
Pulld uses checks on GitHub's test merge commit when available. Otherwise it checks the branch commit.
Missing CI never counts as passing.
Pulld rechecks active CI every 30 seconds for up to four minutes after review.
If CI finishes later or you rerun a check, rerun the Pulld workflow to refresh the status.

## Next steps

- [Configure workflows](workflows.md) for `.pulld.yaml`, presets, fork reviews, and plugins.
- [Run Pulld in GitHub Actions](github-ci-bridge.md) for reusable workflows and fleet helpers.
- [Sandbox the Pulld Daemon](sandbox.md) to isolate `pulld start` with Bubblewrap or Docker.
