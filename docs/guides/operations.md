# Operate Pulldemon

Pulldemon splits operation across three stateless or lightweight components: GitHub Actions (job dispatch and safe publication), your Cloudflare Durable Object relay (OIDC auth and WebSocket queue), and your self-hosted daemon (`pulld start` inside Bubblewrap or Docker).

## Read a review without starting another one

An editor or local script can read an existing review with `resolvePullRequestReview`.
Pass the current pull request and its issue comments from GitHub’s REST API.
Read every page. Set `complete` to false if a page failed or more pages remain.
Use the configured GitHub App ID. For GitHub Actions, pass `trust: {}`.

```ts
import { resolvePullRequestReview } from 'pulldemon'

const decision = resolvePullRequestReview({
  prNumber: pull.number,
  headSha: pull.head.sha,
  baseRef: pull.base.ref,
  baseSha: pull.base.sha,
  comments,
  complete,
  trust: { appId: reviewAppId },
})

if (decision.status === 'completed')
  console.log(decision.verdict, decision.problems)
else
  console.log(decision.status)
```

Only a completed review of this revision has a verdict.
The reader requires a stored result before it can return `ready`.
An older comment can still explain a blocker.
For `review` or `delicate`, ask a maintainer to read the change.
A failed retry can carry a `previousBlocker`. It still needs attention.
If trusted reviews disagree, the result is `unverified`.
Read the revision again before acting. Check CI and merge requirements separately.

An unfinished review can include `capacityReason` when the retry marker matches the head commit, base commit and branch.
Use it to explain the delay. Keep any `previousBlocker` open.

| Reason | Why the review stopped |
| --- | --- |
| `daily_budget` | The daily review limit ran out. |
| `daily_share` | Pulldemon kept the remaining reviews for pull requests with fewer reviews. |
| `paused` | Reviews were paused. |
| `plan_limit` | The agent plan reached its limit. |
| `daemon_busy` | The review machine was busy. |
| `daemon_offline` | The review machine was offline. |
| `provider_capacity` | The agent provider reached a limit. |
| `deferred` | The machine deferred the review without recording a more specific reason. |

An absent reason gives no evidence of a capacity problem. Never start another review from this field alone.

To see what happened to a blocked review, also pass `checkRun`.
Use the latest `pulld / review` check from the configured App on this commit.
If the check is still running, wait for it to finish.
The optional `decision.repair` field reports the outcome for this review.

| Outcome | Meaning |
| --- | --- |
| `disabled` | Automatic repair was off. |
| `skipped` | Pulldemon skipped the repair. Read the check for details. |
| `failed` | The repair failed. |
| `no_push` | The attempt ended without a push. |
| `pushed` | Pulldemon pushed a patch. Wait for a review of the new commit. |

If the field is absent, the outcome is unknown. A push alone never clears a finding.

The repair belongs to the commit that had the problem.
For example, a review of commit A can push commit B.
To inspect that repair, pass A’s head SHA, base SHA, base branch and check with its matching review comment.
Only that decision can report `pushed`. Once the comment changes, you may need the earlier review record.
For a merge decision, read B instead. The review of A is stale for B.

## Read a review result in GitHub Actions

A successful job can skip review. Use the outputs from the [composite action](../../action.yml) or [reusable workflow](../../.github/workflows/pulld.yml).

| Output | Meaning |
| --- | --- |
| `review-status` | `completed`, `reused`, `skipped` or `incomplete`. Missing output means no confirmed result. |
| `reviewed-sha` | Commit targeted by this review. A reused review reports its original commit. |
| `review-verdict` | Only completed reviews report `ready`, `review`, `delicate`, `blocked` or `dismiss`. |
| `blocking-count` | Active blocking findings after dismissals. Empty unless completed. Explicit change requests can block with zero findings. |
| `review-reason` | For example, `same_head`, `same_change`, `ignored_changes`, `daemon_busy`, `head_changed`, `closed`, `author_asked`, `only_docs` or `partial_review`. |
| `review-retryable` | `true` for busy or offline daemons, agent provider limits, deferred jobs and unverified PR state. |

When a daemon pauses a lane, the relay can assign work to another matching daemon.
If all matching daemons paused that lane, a job normally waits 30 seconds.
A trusted scheduled job stops waiting when the relay confirms a manual pause and the job is still queued.
An explicit `INPUT_QUEUE_WAIT_SEC` sets the wait in both cases.
Then the comment says that a person paused the reviews, or that the plan reached its limit.
If no daemon can run a required security pass, the check fails and reports `incomplete`.
Check `review-retryable` before requesting a new review on the latest commit.

A **partial review** did not cover the whole change. It happens when the diff is too large, lacks a changed file or cannot be read, or when the security pass cannot finish.
It also happens when part of the reviewer's answer cannot be read, when the answer has text and no list of problems, or when the run stops after the answer.
The comment then lists each part, and you can run the review again.
The comment shows the findings and names each file that did not fit in the diff.
Pulldemon sends hand-written files first, then translations, then generated files such as lockfiles.
A partial review never reads as Ready and never adds `pulld:ready`. Its check fails, unless a [plan limit](#when-the-plan-limit-is-reached) is the only cause.
To get a complete review of a large change, split the pull request.
If GitHub does not take the comment, the check `pulld / review`, the job summary and the job log show the review.
If an earlier review blocked the pull request, a partial review keeps `pulld:blocked` and says that it does not clear the earlier result.

Pulldemon leaves one built file, `dist/action.mjs`, out of the diff. The comment then says `Not read: dist/action.mjs (built file)`.
Such a review is never Ready and never merges by itself, because a built file runs code.
Check in CI that the committed file matches a fresh build.

A **generated file that does not fit** gets the same treatment, and the review is not partial because of it. No new run could read that file, so the comment asks a person to check it.
Pulldemon knows lockfiles, `openapi*.json`, the snapshots of Drizzle migrations and data files in a `generated/` folder by their names.
A name alone never counts for a program. To mark one, or any other file, add it to `.gitattributes` on the base branch. GitHub then folds it away too:

```gitattributes
src/api/client.ts linguist-generated
```

A mark that the pull request itself adds does not count.

Files that **came with a merge of the default branch** are named and not read. This happens when a pull request targets another branch, and that branch is behind `main`.
The comment then says `Already on main, so not read here`. The risk rules still count these files.
Pulldemon asks GitHub for the newest commit of the default branch, and it leaves a file out only when the change is the one that `main` made. A backport of the same lines is read.
When nothing else is left to read, as in a release from `main`, the review reads all of it.

### After a new push

The next review reads **only what is new** in the pull request. It compares each file with the last review, so a merge of the base branch does not count as new.
The comment then says `Reviewed the new lines from abc1234 to def5678. The rest was reviewed at abc1234.`
The reviewer also gets the whole patch, each open problem, the last result, and the names of the files that the base branch brought.
Such a review never makes a result cleaner by silence. An open problem stays open, and the risk can only rise.

Pulldemon reads the **whole change** again when:

- a person asks, with a comment, the `pulld:review` label, the button on the check or a second start of the run;
- the last review did not cover the whole change, or an older release wrote it;
- the change was over 120,000 characters, and it is smaller now;
- the target branch, `.pulld.yaml`, `REVIEW.md`, a file for agents such as `AGENTS.md`, or the workflow inputs for the agent changed;
- somebody rebased or force-pushed;
- more than 60% of the change is new, or four small reviews came before;
- the last review doubted the change itself, or asked for changes and named no problem.

Pulldemon starts **no review** when the change is the same, for example after a merge of the base branch. The check is then grey, and red while a problem is open.
A change that can merge by itself still gets a small review. Set `reuseApprovalOnSameIntent: false` to always get one.

The same happens when every new file is data that `ignorePaths` covers, such as images or JSON. The check names those files.
A lockfile, a script or a file under `dist/` always gets a review.
So does JSON in the root folder, in a hidden folder such as `.vscode`, or with a known config name such as `renovate.json`.

The separate security check follows the new files. It also runs when the last one did not run.

With the `security` reviewer, a second pass looks only for security problems. It costs about a third of a review, so it needs a reason:

- The change comes from a fork, or from somebody whom GitHub does not name as one of you.
- It touches a sensitive or protected path, or a file with a name such as `auth`, `session` or `webhook`. `COPY.md` alone is no reason.
- It can merge by itself.

When a security pass runs, the check and action summary show whether it introduced a review blocker.
The action reports `followUpUsage.security.blockingOutcome` as `introduced`, `unchanged` or `incomplete`.
An explicit change request can introduce a blocker without a finding. An advisory finding alone cannot.
Count completed passes separately from incomplete attempts. The repository's merge rules still apply.

For a pull request workflow with a reusable job called `review`, use this condition on a downstream job.

```yaml
needs: review
if: >-
  needs.review.outputs.review-status == 'completed' &&
  needs.review.outputs.reviewed-sha == github.event.pull_request.head.sha &&
  needs.review.outputs.review-verdict == 'ready'
```

For a composite action step with `id: review`, use `steps.review.outputs` instead.
Check the status first. GitHub can treat an empty value as zero in numeric comparisons.
These outputs leave the repository's approval and merge rules unchanged.
The review job fails when it finds a blocking problem. To run a downstream job then too, start its condition with `!cancelled() &&`.

### After a complete review

| What the review says | Check `pulld / review` | Job |
| --- | --- | --- |
| No blocking problem | green | passes |
| A blocking problem | red | **fails** |
| The reviewer does not want the change, and names no problem | red | **fails** |
| No new blocking problem, and an older daemon did not check an earlier one | grey | passes |

A red check stops a merge only when the branch rules of your repository require it:

- **With a GitHub App**, require the check `pulld / review`, and not the job. A person can close a problem without a push. Then the check changes, and the job does not.
- **Without a GitHub App**, require the job. After you close the last problem, use **Re-run failed jobs** in GitHub. The job stays red until that new review.

You do not have to push to get past a blocking problem. [Reply to the finding](workflows.md#reply-to-a-finding), or tick **Dismiss** where it has a box.

- When the last blocking problem is closed, the check turns grey. GitHub counts grey as passed. The label `pulld:blocked` stays until the next review.
- When you reply that a closed problem must be fixed after all, the check is red again.
- When you reply that a problem is fixed, the check stays red until a review of the new commit.
- When you open the thread again in GitHub or delete our reply, only the next review makes the check red.
- When the reviewer names no problem, or rejects the change as a whole, no closed problem is enough. Push a change, or start a new review.
- When a change needs the separate security check, a blocking problem keeps that check from running. After you close the problem, start a new review.
- A review-only workflow does not listen to comments, so nobody can close a problem there. Push a fix.

### When nobody reviews the change

A run has one ending. The comment, the check, the label, auto-merge, the job and the outputs all follow it.

| What happened | Check `pulld / review` | Job with a GitHub App | Job without one |
| --- | --- | --- | --- |
| No daemon is free or online, or somebody cancelled the run | grey | passes | **fails** |
| A confirmed [plan limit](#when-the-plan-limit-is-reached), a pause or a daily budget that is used up or [kept for other changes](#which-review-goes-first) | grey | passes | passes, with a warning |
| The author asked for no review, or only documentation changed | grey | passes | passes |
| The pull request is closed, or it has a newer commit | grey | passes | passes |
| The review failed or could not start | red or grey | **fails** | **fails** |

GitHub Actions has no grey result for a job. Without a GitHub App there is no check of ours, so only a failed job can say that a review is still due.
A limit, a pause and a budget are choices of the owner, so they fail nothing. The comment says that nobody reviewed the commit.
To start the review again, use **Re-run failed jobs** in GitHub.

While an earlier review holds a problem that nobody fixed or closed, every ending in this table is red and keeps the label `pulld:blocked`.
Only a complete review or a person can clear it. When a person closes the last problem, the check follows as after a complete review.

Pulldemon also turns off the auto-merge that it turned on itself, unless the newest commit has a complete review that is ready and names no smaller problem.
It leaves auto-merge alone when a person turned it on.

### When the plan limit is reached

A plan limit does not block a merge. The check is grey, the job passes and the comment shows the reset time when the provider reports one.
The review still counts as unfinished: `review-status` is `incomplete` and `review-reason` is `provider_capacity`.

The check stays red, and the comment says why, when:

- An earlier review found a problem that blocks the merge. The comment keeps that problem and adds a note.
- The last review of the same commit was only partial. The comment keeps it and adds a note.
- `.pulld.yaml` sets `classifierMode: enforce`.
- Pulldemon cannot read the policy or the earlier review.
- The provider did not confirm the limit. A crash whose log mentions a limit is not a limit, and a limit for one minute is not a used-up plan. A daemon from before this release cannot confirm one.
- Auto-merge may still be on without a person behind it. Pulldemon turns off the auto-merge that it turned on itself.

When every provider on a machine is at its limit, the daemon pauses its lanes and starts them again by itself:

- With a known reset time, a few minutes after it.
- Without one, after an hour. If the limit is still there, it waits 2, 4 and then 6 hours between tries.

`pulld status` shows the time, for example `Paused until 14:03. Plan limit.` To start earlier, run `pulld resume all`.
A lane that you paused yourself stays paused until you resume it, also when a limit comes and goes.

To block merges until a review finishes, add this job and require it in your branch rules.

```yaml
review-finished:
  needs: review
  if: always()
  runs-on: ubuntu-latest
  steps:
    - env:
        STATUS: ${{ needs.review.outputs.review-status }}
      run: '[[ "$STATUS" == completed || "$STATUS" == reused ]]'
```

## Compare review inputs

Open **Review context** in the PR overview or run a local review.
Compare the base and head, file source, changed paths, rule files and policy files.
A rename lists both paths. Long lists show up to ten paths and count hidden entries.
The summary identifies supplied inputs. It cannot prove which files the agent read.
Check the review reason and score breakdown for the hold.

### Include related work

In the PR title or description, write `Fixes #12`, `Related to #34`, or `Stacked on #56`.
The GitHub action looks up at most three distinct references in the same repository.
It skips the current PR, unavailable references and examples in code blocks.
Without explicit references, the action makes no related work requests.

The PR overview lists the type and number of each result under **Review context**.
The primary review also receives the state. Workspace snapshots include up to 120 characters of each title.
The action omits linked descriptions and comments. These references never grant approval or permission to close issues.

### Compare review passes

When both commits match, the action can reuse the verified file list and full patch for the security review.
It checks the live commits again and builds each snapshot separately.
A review of only the new lines reads `.pulld-incremental.patch` in the snapshot. The full patch stays available in `.pulld-diff.patch`.
Reviews without a snapshot use the full comparison and keep the existing size limits.

## Check live health

Check connected daemons, active jobs, and provider readiness on the relay:

```bash
curl -sS https://pulld-relay.<your-subdomain>.workers.dev/health
```

Inspect active daemons and recent jobs from the CLI:

```bash
export PULLD_CLIENT_TOKEN="<your-daemon-token>"
pulld ps --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Check local agent CLI authentication without starting a job:

```bash
pulld auth
```

## Diagnose a review that fails before dispatch

A connected daemon can be idle while the relay rejects a review.
Open the failed GitHub Actions run and find the registration error.

| Run log | What to check |
| --- | --- |
| HTTP 403 with `job_workflow_ref` | Compare the reusable workflow path and ref with the [relay allowlist](../../relay/README.md#3-configure-daemon-token-and-oidc-allowlist-plane-2). |
| `github_unavailable` | The relay could not verify the pull request. If the review shows a UTC retry time, rerun the workflow after that time. |

For a direct review job on a private relay, check `PULLD_OIDC_REVIEW_WORKFLOW_REF` if you restrict workflow refs.
Set it to the exact [workflow ref](https://docs.github.com/en/actions/reference/security/oidc) ending in `@refs/heads/main`.
This rule requires `pull_request_target` on `main` and the `pulld-review` environment.
Keep the repository or owner allowlist in place.

After the retry, confirm the review links to the latest commit on the pull request.

## Submit, watch, and cancel jobs

Enqueue a manual job, stream live events with reconnect replay, or cancel a running job:

```bash
pulld submit --relay https://pulld-relay.<your-subdomain>.workers.dev \
  --repo owner/repo \
  --prompt "Inspect the latest CI failure and summarize root causes."

pulld watch <job-id> --relay https://pulld-relay.<your-subdomain>.workers.dev
pulld cancel <job-id> --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Cancelling a job aborts the running provider process on the daemon and prevents new GitHub publications. Any GitHub write already in flight may still complete.

## Test collectors and brokered tools locally

Run built-in pre-flight collectors or test brokered read tools locally before pushing changes to GitHub Actions:

```bash
pulld collect ci-review --repo owner/repo --out /tmp/context.json
pulld tool list --local
pulld tool sentry-issue --issue-id 123 --local --tools examples/automations/sentry.ts --env-file .env
```

`--local` runs tools through the same registry, secret scrubber, and output size cap used inside GitHub Actions.

## Preview a shared review budget

Run this on the daemon host after a batch of pull requests.

```bash
pulld status --review-budget 100
pulld status --review-budget 100 --json
```

The number limits provider starts in a simulation. The command never delays or cancels work.
One start means one call to run or resume an agent provider. A start can make several model requests.

The daemon combines all repositories and providers in the sample.
It counts retries, provider switches and verification resumes.
It groups security reviews and automatic repairs with their primary job when they share a review run ID.
Older actions can report separate reviews and omit unlinked repairs.

The preview considers runs in the order they first started.
If all observed starts for a run fit, it subtracts them from the budget.
Otherwise, it counts the run in `wouldDefer` and considers the next run.
For example, a budget of ten starts fits five reviews that each used two starts.

The daemon samples the first 1,000 runs after startup. It keeps counting their follow-ups.
When it excludes a new run, the preview sets `truncated` to `true`. Restarting clears the sample.
The preview includes only starts already observed on this daemon. Active runs can still grow.
It cannot predict remaining subscription capacity or account for work on another daemon.

The JSON field `reviewBudget.providers` shows reported token counts across the entire sample.
Check `missingUsage` before comparing providers. It includes pending starts and starts without a usage report.
Cached input counts are part of input where providers report them.

A review with Claude keeps its prompt cache for five minutes, because a longer time costs more and a review ends sooner.
To choose another time, set `CLAUDE_CODE_PROMPT_CACHE_TTL=1h` where Pulldemon starts.

Use `reviewBudget.pullRequests` to see how many distinct PRs the budget covers.
The preview counts PRs by repository and number. Unlinked runs consume starts but do not count as PRs.

- `observed` counts all PRs in the sample.
- `anyRunFits` counts PRs with at least one run that fits.
- `lastRunFits` counts PRs whose last observed run fits, including repeat reviews on the same commit.

Runs keep their original start order when a follow-up arrives. The preview does not check GitHub or confirm verdicts.
For example, 50 PRs each get a second run after all first runs start.
If only the first 50 runs fit, `anyRunFits` is 50 and `lastRunFits` is zero.
Increasing the limit can admit a large early run and leave less room for later runs.

Use `reviewBudget.byRevision` to see which changes account for the most starts and tokens.

| Group | What the daemon observed |
| --- | --- |
| `firstObserved` | The first run for a pull request in this sample. Earlier reviews may exist. |
| `newHead` | Another run for that pull request on a commit the sample has not seen for it. |
| `sameHead` | Another run for that pull request on a previously observed commit. |
| `unlinked` | No pull request number. |

Linked passes and retries count with their original run, even after another push.
A repeated head can reflect a changed base or a requested review. Check the reason before skipping work.
Provider and revision totals describe the same starts. Do not add the two sets of totals.

## Set lanes and capacity

Pulldemon separates fast pull request reviews from patch and monitor runs using two execution lanes in `~/.config/pulld/profile.yaml`:

- **`lanes.review`**: Fast pull request reviews. The agent only reads. It gets no shell and no user MCP server. Codex runs [without a shell](sandbox.md#what-each-job-may-do) when its startup self-probe passes.
- **`lanes.patch`**: Verified fixes, repairs, and monitor pull requests with concurrency limits, daily job caps, degraded-priority gates, and optional opt-in craft skills.

```yaml
mode: laptop # laptop | server (or init --mode review-only)
relayUrl: https://relay.pulld.dev
defaultAgent: auto
driverOrder:
  - claude
  - codex
  - opencode

lanes:
  review:
    maxConcurrency: 2
    skills: []
  patch:
    maxConcurrency: 1
    maxJobsPerDay: 4
    minPriorityWhenDegraded: 50
    skills: []
```

A review reads the top-level `skills` only when it can also write the title or description of the pull request.
To give every review a skill, list it in `lanes.review.skills`.

Default lane budgets by `pulld init --mode`:

| Mode | `lanes.review` | `lanes.patch` |
| --- | --- | --- |
| `review-only` | `maxConcurrency: 2` | `paused: true`, `maxJobsPerDay: 0` (`allowedLanes: [review]`) |
| `laptop` | `maxConcurrency: 2` | `maxConcurrency: 1`, `maxJobsPerDay: 4`, `minPriorityWhenDegraded: 50` |
| `server` | `maxConcurrency: 3` | `maxConcurrency: 2`, `maxJobsPerDay: 10`, `minPriorityWhenDegraded: 50` |

### Which review goes first

When reviews wait for a machine, the most important one starts first. `pulld retry` uses the same order.

| Review | Priority | When half of `maxJobsPerDay` is used |
| --- | --- | --- |
| A person asked for it | 15 | starts |
| A problem of an earlier review blocks the merge | 14 | starts |
| First or second review, and a sensitive or protected file changed | 13 | starts |
| First or second review, and more than 300 lines changed | 12 | starts |
| Any other first or second review | 11 | starts |
| Third or later review of the same pull request | -1 | waits |

- The title and the description of a pull request never change its place. Tests, lockfiles and ignored files do not count as changed lines.
- For a review that waits, the check is grey and the comment says why. Start the run again to get it on the same day.
- `maxJobsPerDay` stays the hard limit. A security check is a second job. When a change needs one, its review starts only if both fit.
- A workflow can set its own `priority`. The default `0` leaves the choice to this table. A review below `0` waits like a third one, unless a person asked for it or a problem blocks the merge.
- An older Action sends no such order, so the daemon treats its reviews as before.

Control the running daemon live over its `0600` local Unix control socket (or from `npx pulldemon ui`):

```bash
pulld status
pulld pause patch      # accepts review, patch, or all
pulld resume patch     # resumes paused lane
```

## Read your reviews on one page

`npx pulldemon ui` opens a page on your machine. It lists the pull requests that Pulldemon reviewed in the last 30 days, with a report for each one and a few numbers.
It reads GitHub with the login of your GitHub CLI, keeps nothing on disk, and works when the background service is stopped.

```bash
npx pulldemon ui                          # the GitHub repository of this folder
npx pulldemon ui --repo owner/name        # another repository
npx pulldemon ui --bot-name "my-app[bot]" # reviews by an App that somebody else owns
```

The page counts a review by GitHub Actions, by a person who can push, or by an App of the repository owner. Anybody else can copy the hidden lines of a review, so their comments do not count.

## Manage the daemon service

On Linux hosts running [examples/sandbox/pulld-daemon-bwrap.service](../../examples/sandbox/pulld-daemon-bwrap.service):

```bash
systemctl --user status pulld-bridge.service
journalctl --user -u pulld-bridge.service -n 100 --no-pager
systemctl --user restart pulld-bridge.service
```

Sending `SIGTERM` drains active jobs up to `TimeoutStopSec` before exiting.
If no daemon is connected, GitHub Actions waits up to `wait-for-daemon-sec` (30 seconds by default).

If every connected daemon is busy, the default queue wait is five minutes.
For a PR review, Pulldemon checks that the PR remains open, ready for review and on the same revision.
If that check passes, Pulldemon keeps the same job queued for up to five more minutes.
Pulldemon checks the head commit, base commit and target branch again at claim and before publication.
If a check fails, Pulldemon skips the review.

A review that waits more than ten seconds also gets a check when a daemon claims it.
If the pull request closed or has a newer commit, Pulldemon cancels the review.
The daemon gives this check three seconds before it starts the agent. If GitHub needs longer, the agent can start first.

The extra wait stays within the job timeout. An explicit `INPUT_QUEUE_WAIT_SEC` sets a single hard limit.
If no daemon claims a required review before the timeout, the workflow job and the App check fail.
When a daemon has capacity, rerun the workflow on the current commit.

## Run private reviews on a self-hosted runner

Set the repository Actions variable `PULLD_REVIEW_RUNNER` to a dedicated Linux runner label.
Use an isolated, disposable runner with Git, Bash and standard Ubuntu tools. Keep deployment credentials off it.
The [shared workflow](../../.github/workflows/pulld.yml) uses that label only in a private repository for:

- pull requests and review comments from the same repository by an owner, member or collaborator
- issue comments and issues by an owner, member or collaborator
- rerequested Pulld checks
- stacked PR retargeting after a same-repository pull request merges

Public repositories, fork pull requests and other events keep the GitHub runner. To restore the default for all runs, remove the variable.
Pulldemon does not install packages or change kernel settings on self-hosted runners.
Patch verification still requires Bubblewrap.

### Run private monitors and automations on a self-hosted runner

Set the repository Actions variable `PULLD_MONITOR_RUNNER` to a dedicated Linux runner label with enough memory for dependency installs and verification (separate from `PULLD_REVIEW_RUNNER`).
The [monitors](../../.github/workflows/monitors.yml) and [automations](../../.github/workflows/automations.yml) workflows use that label only in a private repository for `schedule` and `workflow_dispatch` triggers.
Public repositories and other triggers keep `ubuntu-24.04`.
When Bubblewrap is unavailable inside an isolated self-hosted runner container, those workflows skip host package installs and run dependency installation, collection and verification with a sanitized environment directly in the container.

## Handle provider limits and auth failures

One job at a time can use a shared Codex login on a daemon.
Automatic selection tries the next eligible provider while the login is busy.
If a review requires Codex, it stays queued until a slot opens or the queue timeout expires.
API keys keep their configured concurrency.

Set `driverOrder` in `~/.config/pulld/profile.yaml` so Pulldemon fails over automatically when a provider hits usage or rate limits:

```yaml
driverOrder:
  - codex
  - claude
  - agy
  - opencode
```

When a provider returns a capacity or rate-limit error on turn 1, the daemon places it on a 15-minute cooldown and retries the job on the next ready provider.

This is only for the background service, which moves to the next provider by itself. `pulldemon review` stops and asks when your Claude Code is not ready.
To use Codex in a local review, add `--driver codex` for one review, or put `codex` first in `driverOrder` for all of them. The background service follows the same order.

If a local CLI login expires, re-authenticate on the daemon host as the daemon user:

```bash
claude auth login
codex login
pulld auth
```

If you run the daemon with the unit or the container of the [sandbox guide](sandbox.md#sign-in-again), it has its own login. Then use the commands there.

Restart `pulld-bridge.service` after updating `~/.config/pulld/profile.yaml` or upgrading the installed `pulldemon` package.

## Fleet digest and queue triage

Run the zero-LLM fleet digest to summarize pull requests needing human attention into one pinned tracking issue (`<!-- pulld:state:fleet-needs-you -->`):

```bash
pulld digest --repos owner/repo-a,owner/repo-b --target owner/control-repo
```

Pulldemon ranks a PR when its trusted review matches the head commit, base branch and base commit.
The review must include a score, and CI must pass.
Pulldemon lists missing reviews, retries, author changes and CI problems separately.
If a review lacks base information, request a new review.

To find reviews waiting for capacity after a GitHub Actions workflow ends, run the digest in read-only mode.

```bash
pulld digest --repos owner/repo-a,owner/repo-b --dry-run --json
```

The `retryablePrs` list uses the latest trusted overview for each open, non-draft pull request.
The action records a retry only when it can verify the review inputs and update the working comment.
The digest checks the head commit, base commit and base branch again.
Check `warnings` for incomplete scans. Missing comments can also leave reviews out of this list.
The digest never starts a review.

To start those reviews, run this on the machine that reviews. It needs the GitHub CLI, signed in as a person who can run Actions there.

```bash
pulld retry --repos owner/repo-a,owner/repo-b --dry-run
pulld retry --repos owner/repo-a,owner/repo-b
```

If your own GitHub App writes the reviews, add `--bot-name "my-app[bot]"`.
Each call starts only as many reviews as the machine can do now, so call it again until nothing waits.
A timer that calls it every ten minutes is enough. It starts nothing while reviews are paused or used up for today. It leaves the second half of a daily limit to [the reviews that may not wait](#which-review-goes-first).
It leaves a run alone after five attempts, because then a person must look.

Pulldemon reads up to ten pages each for open PRs, changed files, comments and tracking issues.
If a read fails or more pages remain, the digest shows **Partial scan**.
Check the warnings before acting on the queue.

**Auto-merge recorded** counts PRs where GitHub recorded an auto-merge request. A person may have approved them.
Merge and approval times start when the PR opened. Approval timing includes only PRs with usable approval timestamps.

### Compare review decisions with later fixes

Preview the last 30 days without posting an issue.

```bash
pulld digest --repos owner/repo --outcomes --outcome-window-days 30 --dry-run
```

With `classifierMode: observe`, compare each suggested risk change with later reverts and follow-up fixes.
The digest counts only trusted overviews that identify the merged PR head.
Both the original PR and the fix must fall within the window.
Missing links and recent merges can hide problems. Check the sample size before changing policy.

### Check a policy against past PRs

From the repository checkout, save one sample and reuse it across policy changes.

```bash
pulld eval collect --repo owner/repo
pulld eval run --repo owner/repo
pulld eval run --repo owner/repo --baseline-recall 0.8 --baseline-noise 0.2 --baseline-precision 0.95
```

To reuse a baseline, copy the rates from `pulld eval run --repo owner/repo --json`.
The text display rounds percentages. Using those rounded values can flag an unchanged sample.
Replay checks which changes the policy holds for review. It never calls an agent provider.
Review the labels before relying on them. A clean sample can include an unreported defect.

Only the baselines you specify apply.
Recall needs a known incident, revert or follow-up fix. Noise needs a clean case.
Precision measures the clean share of cases the policy allows. It needs at least one allowed case.
The command exits with code 1 when any of these conditions apply.

- Recall falls by more than two percentage points.
- Noise rises by more than five percentage points.
- Precision falls below the specified minimum.
- A requested metric lacks cases.

With `--json`, check `baselineDiff.insufficient` for missing samples and `baselineDiff.regressed` for measured regressions.

See [examples/workflows/pulld-fleet-digest.yml](../../examples/workflows/pulld-fleet-digest.yml) and [examples/workflows/pulld-fleet-automations.yml](../../examples/workflows/pulld-fleet-automations.yml) to automate daily digests and weekly fleet runs.
