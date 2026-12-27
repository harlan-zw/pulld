# Configure workflows

Pulldemon separates GitHub Actions plumbing from repository policy.
Install one zero-touch GitHub Actions workflow, then configure review roles, presets, and gates in `.pulld.yaml` on your default branch (and any other base branch that receives pull requests).

## Zero-touch GitHub Actions workflow

Set `PULLD_RELAY_URL` once as an organization or repository variable.
Add [examples/workflows/pulld.yml](../../examples/workflows/pulld.yml) as `.github/workflows/pulld.yml`:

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
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      PULLD_GITHUB_TOKEN: ${{ secrets.PULLD_GITHUB_TOKEN }}
```

This single caller handles four event groups:

| Event | Trigger | Default behavior |
| --- | --- | --- |
| `pull_request` | `pr_review` | Reviews same-repo non-draft pull requests and posts a live `Reviewing` placeholder. |
| `issue_comment` | `issue_comment` | Responds to commands that mention your GitHub App, and to checkbox edits, from authorized users. |
| `pull_request_review_comment` | `review_comment` | Answers a reply in a review thread, and does what it says. See [Reply to a finding](#reply-to-a-finding). |
| `issues` | `issue_opened` | Triages a new issue when its author is an owner, member or collaborator. Other issues wait for the `pulld:triage` label. `ready` or `pulld:implement` from a maintainer starts an implementation. |

### Reply to a finding

Reply in the thread in your own words. Pulldemon answers in one or two short sentences and says what it did.

| You reply | Pulldemon does this |
| --- | --- |
| "We do this on purpose" | Closes the finding on this pull request. For a small remark, it also says what it will leave out on the next ones. |
| "Not now" | The same. |
| "Fixed in abc123" | Reads the newest commit. It says "Fixed" and links the changed line, or it says what is still there. |
| "Why is this a problem?" | Explains it. Nothing closes. |
| "I don't agree, because ..." | Checks again. It drops the finding, or says once why it keeps it. |
| "I was wrong, this must be fixed" | Opens the finding again. To open the thread again in GitHub does the same. |

The newest decision counts.

- **A closed problem never merges by itself.** It stops blocking, and that is all. Auto-merge stays off, the label asks a person to look, and the comment keeps a line such as "Closed by octocat, not now: SQL injection in login."
- **The check follows.** With a GitHub App, the check `pulld / review` turns grey when you close the last blocking problem. Without one, run the failed job again. See [After a complete review](operations.md#after-a-complete-review).
- **A worse one still counts.** The finding is raised again when it is rated higher, or when a serious one with the same title stands somewhere else in the file.
- **Only a person who can push can close a finding.** GitHub must confirm that at that moment. On a pull request from a fork, Pulldemon answers and closes nothing. It always says why.
- **Our reply holds the decision.** Delete it, and the finding counts again. An edited reply counts for nothing.
- **Only our own answers count.** A decision counts when the bot that reviews now wrote it. After you change that bot, for example from the job token to a GitHub App, close the finding again.
- **"Fixed" needs a proof.** The file of the finding must hold a line that the last reviewed commit did not have. A repair that only deletes lines waits for the next review.

### Leave out small remarks

A small remark is a smaller problem or an optional note. Each one has a box under it.

- **Leave out remarks like this in this repository:** Tick it under "The getter has no `get` in its name", for example. Pulldemon answers with one comment that says what it will leave out.
- **Dismiss:** This box stands under serious remarks, remarks about security, and remarks on a pull request from a fork. It counts on that pull request only.

A blocking problem has the box **Dismiss** only when no reply can close it. That is so for a line outside the diff, and on a pull request from a fork.

A reply in a review thread does the same when the thread is about a small remark. The Action opens such threads only with `inlineFollowUps: true` in `.pulld.yaml`. The App does not open them.

**What the next review does:** It still reports the remark, and it decides the result as if nobody had said anything. Then the comment moves the remark into a closed list, "Left out 1 small remark", with a link to where you said it. So a memory can never make a pull request ready.

**How to make it forget:** Delete its comment or its reply. To take the tick away is not enough. An edited comment counts for nothing.

**The limits:**

- A remark is left out only when the reviewer recognizes it and two words of its title match. A remark in other words can come back.
- Nothing is left out while a problem blocks the merge.
- One review leaves out 5 remarks at most, and 3 for one memory. When more than 3 seem to fit, all of them show.
- A phrase that fits many kinds of remarks is refused, such as "missing checks".
- The label `pulld:memory` marks each pull request that holds a memory. Search for it to see them all. A review reads the 20 of them that changed last, and uses the newest 20 memories.
- A memory counts only while the person who gave it can push.

| Setup | Can a person teach a small remark? |
| --- | --- |
| The workflow above, with the job token or your GitHub App | Yes |
| Your own relay with the GitHub App | Yes, with the box |
| `pulld onboard --review-only` | No. Its workflow does not listen to comments, so its reviews show no box. |
| A pull request from a fork | No. The box says "Dismiss". |
| A user token as the bot | No. Nobody could tell the words of the bot from the words of that person. |
| `pulld review` on your machine | No. Its comment shows no box. |

### When the result changes

The review check and the label change with the next review. A push starts one, and so does a comment that asks your GitHub App for a review.

### Issues and text by people outside the repository

Outside issues are opt-in. A new issue starts no agent unless GitHub says that its author is an owner, member or collaborator, or can push to the repository.
There are two ways to let one in:

1. **One issue:** a maintainer adds the `pulld:triage` label. Create the label once with `gh label create pulld:triage`.
2. **Always:** set `outsideAuthors` in `.pulld.yaml` on the default branch.

```yaml
outsideAuthors: true # everybody
```

```yaml
outsideAuthors: # only these logins
  - acme-agent[bot]
```

Triage of an outside issue has no write tools. It can post one triage comment and set the matching label.

Pulldemon skips automatic reviews of pull requests opened by bots, even when a person pushes a change.
A maintainer can still request a review in a comment.
If you require `pulld / review` before merging, request that review on a bot pull request.

The `outsideAuthors` setting controls whether the review reads the title and description of a pull request by an outside author.
By default, a review reads the changes but leaves that text out. The comment says so. A maintainer can include the text for one pull request by asking your GitHub App for a review in a comment.
Your own agent needs no entry for its pull requests. A review reads the title and description of a pull request by a GitHub App when GitHub shows that the App belongs to:

- The owner of the repository.
- A person who can push to the repository.

A private App, or an App of a company such as Renovate, needs an entry in `outsideAuthors`.
An App can copy words by strangers into its pull requests. So these words, and the words that a maintainer asks for, reach only a job that can comment and nothing else:

- A review that can end in a merge does not get them. That is so with `autoMerge: true`, with the label for auto-merge, and when auto-merge is on already.
- A job that can write does not get them, such as an automatic repair.

When you list an author in `outsideAuthors`, every job gets the title and description of that author. An issue by an App always counts as an issue from outside.

If you use the GitHub App route of a relay instead of a workflow, the same rules apply, with two additions:

- A fork pull request by an outside author waits until a maintainer asks for a review in a comment. If `pulld / review` is a required check, the pull request cannot merge before that.
- `outsideAuthors` opens that door too. With `true`, every push to every fork pull request starts a review, not only new issues.

Workflows created before 0.28.1 filter labels themselves. Add `pulld:triage` beside `pulld:implement` in the `if:` line of your workflow, or copy the [example](../../examples/workflows/pulld.yml) again.

## Bot identity

Pass only `PULLD_APP_PRIVATE_KEY` and `PULLD_GITHUB_TOKEN` explicitly under `secrets:` instead of `secrets: inherit`, so unrelated repository secrets never enter the workflow.
Reusable GitHub Actions workflows (`pulld.yml@v0`, `automations.yml@v0`, and `run-fork-review.yml@v0`) resolve credentials in this order:

1. **GitHub App bot:** Pass explicit `app-id` and `app-private-key`, or set repository or organization variable `PULLD_APP_ID` and secret `PULLD_APP_PRIVATE_KEY`.
2. **User bot:** Pass explicit `github-token`, or set repository or organization secret `PULLD_GITHUB_TOKEN`.
3. **Default fallback:** When neither secret is configured, Pulldemon publishes with `GITHUB_TOKEN`.

## Configure `.pulld.yaml` on the base branch

Keep repository review rules declarative in `.pulld.yaml` at the repository root.
Pulldemon reads `.pulld.yaml` strictly from the target base branch (or default branch) so a pull request cannot weaken its own review policy.
On fork pull request comments, `pulld.yml@v0` checks out only the trusted base branch with `fetch-depth: 1`, `skip-snapshot: 'true'`, and `trust-tier: 'untrusted'`.

```yaml
preset: balanced
verify: pnpm check
autoMerge: false
prConformance: true
reviewers:
  - correctness
  - security
mergeRisk:
  ignorePaths:
    - '**/dist/**'
    - '**/*.snap'
  sensitivePaths:
    - '**/migrations/**'
    - '**/auth/**'
protectedPaths:
  - 'deploy/**'
labels:
  ready: ready
  spec: needs-spec
  needsInfo: needs-info
```

Supported `.pulld.yaml` fields:

| Field | Purpose |
| --- | --- |
| `preset` | Starter preset (`strict`, `balanced`, `frugal`, or `rapid`). Defaults to `balanced`. |
| `verify` | In-runner shell command executed inside Bubblewrap when available (falling back to sanitized Bash) before publishing patches. |
| `allowPushToPrBranch` | Allow verified `propose_patch` fixes to push directly to same-repo pull request branches (`true` or `false`). |
| `autoRepair` | Automatically hand off blocking pull request findings to a separate Repair run (requires `allowPushToPrBranch: true`, a `verify` command, a same-repo trusted PR, and stays within `policy.repairMaxRounds`). |
| `autoMerge` | Enable opt-in auto-merge for verified low-risk pull requests (`true` or `false`). A smaller problem keeps it off until you fix it or merge yourself. Small remarks and older bugs do not. |
| `prConformance` | Auto-fix non-conforming pull request titles and descriptions for the repository owner (`true`) or an explicit `{ authors: [...] }` list. |
| `reviewers` | Specialist review roles (`correctness`, `security`, `regression`, `perf`). |
| `mergeRisk.sensitivePaths` | Glob patterns that elevate merge risk and require flagship review. |
| `mergeRisk.ignorePaths` | Glob patterns ignored during merge-risk scoring. The reviewer still reads these files when they fit, after the other files. |
| `protectedPaths` | Glob patterns that block agent patch proposals. |
| `optionalChecks` | Exact names of checks that you do not wait for, such as a preview. See [Checks that do not count](#checks-that-do-not-count). |
| `gate.skipProseOnly` | Set `true` to start no review when [only documentation changes](../review-a-pull-request.md#skip-changes-to-documentation). In a subfolder, it counts for the files in it. Defaults to `false`. |
| `labels` | Repository label names for `ready`, `spec`, and `needsInfo`. |
| `allowSkipReview` | Set `false` to review every pull request, also when its author writes [`[skip review]`](../review-a-pull-request.md#skip-the-review-of-one-pull-request). In a subfolder, `false` counts for the files in it. Defaults to `true`. |
| `outsideAuthors` | Whose text may reach the agent besides owners, members and collaborators: `true` for everybody, or a list of logins. Defaults to nobody. Scheduled jobs can still look up any issue or pull request with their read tools. |

If the file has a setting that Pulldemon does not know, the review still runs. The log of the run and `npx pulldemon doctor` name it.

See [examples/presets/](../../examples/presets/) for starter `.pulld.yaml` files.

### Checks that do not count

A red or unfinished check normally keeps a review from being green. List the checks that you do not wait for:

```yaml
optionalChecks:
  - Vercel
```

- The first line of the review, our check and the label no longer wait for them. The comment still names each one that did not pass.
- They still block auto-merge.
- A check that GitHub requires always counts, also when it is in the list.
- A name must match exactly. Only the `.pulld.yaml` in the root folder can set the list.

### What setup asks

Run setup from your checkout. In a terminal, it shows two things on one screen, and then asks at most two questions.

```bash
npx pulldemon onboard owner/repo --relay-url <url> --dir .
```

**How the repository merges.** Setup reads the last 60 merges with your own `gh` login, in about six requests.
It shows how often and how fast you merge, which checks were green, and who approved. A habit needs 20 cases, and it must also hold in the newest merges.

| Question | Default | What a yes writes |
| --- | --- | --- |
| Stop waiting for a check? | No | [`optionalChecks`](#checks-that-do-not-count). Setup asks only about a check that is often red or unfinished at a merge, and that GitHub does not require. |
| Mark the costly files as sensitive? | Yes | `mergeRisk.sensitivePaths`. See [Mark costly files](#mark-costly-files). |

- Setup never offers to turn auto-merge on, or to make a rule weaker in another way.
- **Without a terminal, in CI or with `--dry-run`**, it asks nothing, reads no merges and says so.
- **If you have a `.pulld.yaml`**, it leaves the file alone and prints the lines for you to add. Only `--force` replaces the file, with all settings in it.
- **With `--review-only`**, it shows the same facts and asks nothing, because that setup writes no `.pulld.yaml`.

### Mark costly files

Setup also looks for files that are costly to get wrong and that Pulldemon does not mark already.
It reads only the names of the files that Git tracks. It looks for login and secrets, payment, release scripts and database changes.
For a yes without a question, add `--mark-sensitive`.

If a change touches a marked file, its review is never green and never turns on auto-merge.
Auto-merge that is on already stays on.
With `frugal` and `rapid`, a marked file also gets the `flagship` model. With the `security` reviewer, it also gets the security review.

With review-only setup, a review is never green and never merges. There, a mark only names the file as a reason to look.

A name does not show everything. Remove a path that is not costly, and add your own.

## Select a preset (`pulld/presets`)

Use one of four built-in presets in `.pulld.yaml` or programmatically through `pulld/presets`:

| Preset | Focus | Reviewers | Default model tier |
| --- | --- | --- | --- |
| `strict` | Maximum safety | `correctness`, `security`, `regression` | `flagship` |
| `balanced` | Speed and safety | `correctness` | `flagship` (`standard` stage 1) |
| `frugal` | Minimum token cost | `correctness` | `standard` (`fast` stage 1) |
| `rapid` | Maximum ship speed | `correctness` | `standard` (`fast` stage 1) |

High-risk changes (sensitive paths, external forks, or low ease scores) always elevate to the `flagship` model tier.
Stage 1 is a change without production code, such as documentation or tests alone.

With Claude, `flagship` is the newest Opus, `standard` the newest Sonnet and `fast` the newest Haiku that your Claude Code knows. So update Claude Code to get a new one.
The comment names the model that answered. To stay on one version, name it in the `model` input of the workflow.

```ts
import { resolveReviewPolicy } from 'pulldemon/presets'

const resolved = resolveReviewPolicy({ preset: 'strict' })
if (resolved._tag === 'Ok')
  console.log(resolved.value.reviewers)
```

## Opt-in fork pull request reviews

To enable label-triggered reviews on external fork pull requests, add [examples/workflows/pulld-commands.yml](../../examples/workflows/pulld-commands.yml) to `.github/workflows/pulld-commands.yml`.
It listens only to `pull_request_target` (`types: [labeled]`) for the `pulld:review` label and calls `harlan-zw/pulld/.github/workflows/run-fork-review.yml@v0` with zero checkout and `trust-tier: untrusted`.
Comment commands and thread replies stay in `pulld.yml`, so the two workflows never double-run.

## Automations and isolated read tools

Call `harlan-zw/pulld/.github/workflows/automations.yml@v0` for scheduled maintenance with zero-token pre-flight gates and single-issue cross-run state (`<!-- pulld:state:<key> -->`):

- **Built-in maintenance:** Pass `routine: ci-review`, `dependency-updates`, or `stale-prs` (see [pulld-automations.yml](../../examples/workflows/pulld-automations.yml)). `dependency-updates` creates stacked pull requests (minor and patch first, majors stacked on top) and skips waking the daemon when packages are current.
- **Built-in site and performance routines:** Pass `routine: perf-review`, `seo-review`, `vitals-review`, `d1-query-review`, `sentry`, `security-audit`, `eval-review`, or `daily-checkin` directly with `script-env:` and `tool-secrets:` without copying scripts into your repository.
- **Custom isolated scripts and read tools:** Pass `script:` (for example [examples/automations/ci-watch.ts](../../examples/automations/ci-watch.ts)), `script-env:` (multiline `KEY=VALUE` lines for non-secret settings such as `NUXTSEO_ORIGIN` or `D1_DATABASE_PREFIXES`), and `tool-secrets` (multiline `KEY=VALUE` lines for credentials). Pulldemon pins scripts and standalone `tools:` files to the resolved base or default branch commit SHA, runs them inside a read-only Bubblewrap child process that hides `$HOME` and parent GitHub tokens, passes `script-env` into `ctx.env` for both scripts and brokered tools, injects only declared `secrets`, and scrubs secret values before tool outputs return to the daemon.
- **Agent tool discovery:** Brokered tools declare typed `args` schemas surfaced via `pulld tool list` and `pulld tool <name> --help`. Test custom tools locally before shipping with `pulld tool <name> --local --tools <path> --env-file .env`.
- **Post-release checks:** Call `harlan-zw/pulld/.github/workflows/verify-release.yml@v0` on `release: [published]` to run a live `smoke-command` and wake the daemon only if verification fails (see [pulld-verify-release.yml](../../examples/workflows/pulld-verify-release.yml)).
- **Branch repair:** Call `harlan-zw/pulld/.github/workflows/run.yml@v0` with explicit `app-private-key` or `github-token`, `allow-push-to-pr-branch: true`, and `verify` to push verified repair commits directly to same-repo pull request branches (see [pulld-repair.yml](../../examples/workflows/pulld-repair.yml)).

### Built-in site and performance routines

Call `automations.yml@v0` with `routine:` directly (or wrap the exported modules from `pulldemon/automations`):

```yaml
jobs:
  seo-review:
    uses: harlan-zw/pulld/.github/workflows/automations.yml@v0
    with:
      routine: seo-review
      script-env: |
        NUXTSEO_ORIGIN=https://example.com
        EXCLUDE_VITALS=true
      verify: pnpm check
    secrets:
      PULLD_APP_PRIVATE_KEY: ${{ secrets.PULLD_APP_PRIVATE_KEY }}
      tool-secrets: 'NUXTSEO_TOKEN=${{ secrets.NUXTSEO_TOKEN }}'
```

| Routine / Script | Secrets | `script-env` settings | Brokered tools | Pre-flight gate |
| --- | --- | --- | --- | --- |
| `routine: sentry` | `SENTRY_AUTH_TOKEN` | `SENTRY_ORG`, `SENTRY_PROJECT` or `SENTRY_PROJECTS` | `sentry-issue` | Scans one or multiple projects; skips at inbox zero. |
| `routine: security-audit` | `github-token` override (PAT or GitHub App token; default `GITHUB_TOKEN` lacks alert scopes) | Optional `SECURITY_MIN_SEVERITY` (`high`), `SECURITY_SOURCES`, `SECURITY_COOLDOWN_DAYS` | `gh-security-alert` | Follows cursor/link pagination over Dependabot, CodeQL, and Secret Scanning alerts (stripping raw secrets, restricting CodeQL/secret reads and tracking issues to verified private repos); skips when clean or unchanged. |
| `routine: seo-review` | `NUXTSEO_TOKEN` | `NUXTSEO_ORIGIN` (or `NUXTSEO_SITE_ID`), `EXCLUDE_VITALS` | `nuxtseo-action-show` | Fetches ranked NuxtSEO actions (paging past excluded CWV rows); skips when clean. |
| `routine: vitals-review` | `NUXTSEO_TOKEN` | `NUXTSEO_ORIGIN` (or `NUXTSEO_SITE_ID`), `VITALS_MIN_VIEWS` | `nuxtseo-scan-show` | Wakes only on poor field metrics (`>= 200` views) or persistent `>= 2`-scan lab regressions. |
| `routine: d1-query-review` | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Optional `D1_DATABASE_IDS`, `D1_DATABASE_PREFIXES` | `cf-d1-query-summary` | Queries Cloudflare D1 REST + GraphQL over HTTP (7d vs prior 7d), strips SQL literals/comments, and skips healthy budgets. |
| `routine: perf-review` | None (`GH_TOKEN`) | Optional `PERF_MODE` (`optimize` or `regression`), `PERF_MIN_MEASUREMENTS`, `PERF_PERSISTENCE_COUNT`, `PERF_OPPORTUNITY_COOLDOWN_DAYS` | None | Reads `refs/notes/perf`; wakes on confirmed regressions, records Suspects in `regression` mode with 0 tokens, or attacks drift and largest-cost opportunities in `optimize` mode. |
| `routine: daily-checkin` | None | Optional `CHECKIN_REPORT_PATH`, `CHECKIN_WHEN=changed` | None | Reads pre-collected `.checkin.json`; skips on explicit GREEN complete coverage or unchanged `headSha`. |
| `routine: eval-review` | None (`GH_TOKEN`) | Optional `EVAL_WINDOW_DAYS` (`30`), `EVAL_MIN_DISMISSALS` (`3`), `EVAL_COOLDOWN_DAYS` (`7`) | `pr-list`, `issue-get` | Evaluates merged PR escapes, circuit breaker health, and dismissed finding markers; skips at 0 tokens when healthy or unchanged. |
| [ci-watch.ts](../../examples/automations/ci-watch.ts) | None (`GH_TOKEN`) | None | None | Skips or closes state issue when recent workflow runs are green. |

> **Security audit credentials:** `automations.yml@v0`'s default `GITHUB_TOKEN` only requests `contents: read`, `issues: write`, and `pull-requests: write`. Pass `secrets.github-token` with a fine-grained PAT or GitHub App token carrying the minimum read scopes for your enabled `SECURITY_SOURCES` (`Dependabot alerts: Read`, `Code scanning alerts: Read`, and `Secret scanning alerts: Read`, where Secret Scanning requires a GitHub App or PAT), plus `Contents: Write`, `Issues: Write`, and `Pull requests: Write` when the same override token also publishes patches or tracking issues.

## Extend the daemon with a plugin

Use `definePulldPlugin` when starting `startPulldDaemon` programmatically to configure custom bot identity, authorize jobs from `job.metadata`, or filter proposals before publication.
See [examples/custom-task.ts](../../examples/custom-task.ts):

```ts
import { definePulldPlugin, err, ok } from 'pulldemon'

export const customIdentityPlugin = definePulldPlugin({
  name: 'example-custom-bot',
  identity: {
    actorLogin: 'example-agent[bot]',
    gitName: 'example-agent[bot]',
    gitEmail: 'example-agent[bot]@users.noreply.github.com',
    disclosure: 'Published by example-agent.',
  },
  profileOverride: {
    protectedPaths: ['deploy/**'],
  },
  authorizeJob(job) {
    if (job.metadata?.riskTier === 'blocked')
      return err({ _tag: 'Authorization', message: 'Blocked by custom risk policy.' })
    return ok(undefined)
  },
  filterProposal(proposal) {
    return ok(proposal)
  },
})
```
