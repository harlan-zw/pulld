# Choose whose changes you review

Your Claude login, your ChatGPT login and your API keys review your own changes. A local model reviews any change.
These rules apply from 0.29.0.

| Whose change | Claude or ChatGPT login | API key | Local model |
| --- | --- | --- | --- |
| Your own edits, or a pull request you opened from a branch of the same repository | Yes | Yes | Yes |
| A pull request from an account in your `mine` list | Yes | Yes | Yes |
| A pull request from a teammate or a bot | No | Only after you turn it on | Yes |
| A pull request from a fork | Never | Only after you turn it on | Yes |

This page is about `pulldemon review` on your own machine. The [background service](#in-the-background-service) has its own rule.

## Your settings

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

## How Pulldemon knows whose change it is

For a pull request, Pulldemon compares account ids with the account that is signed in to GitHub CLI.
A pull request from a fork counts as a fork, also when the fork is yours.
An agent that opens pull requests from your own account counts as you. Give it its own account if strangers can steer it.

For a local review, Pulldemon asks Git where each commit came from.
A commit counts as yours in these cases:

- You made it on this machine.
- It is on a branch of your main remote.
- It is on the main branch of the parent repository that you chose in GitHub CLI.

Your main remote is `origin`, or the only remote that you have.
Everything else counts as a fork, such as a pull request that you fetched or a branch from another remote.
Pulldemon then names the commit, and prints one command that trusts the code up to now.
Run it when you work with a colleague and have read their commits. A later commit from someone else asks again.
Git can also lose track of your own commit, for example when you pick it onto another branch. The same command fixes that.
If you start your branches from another remote, such as `upstream/main`, trust that branch once:

```bash
git config --add pulldemon.trust upstream/main
```

If you clone a stranger's repository, its branches are on your main remote, so they count as yours.
A change that you apply and commit yourself counts as yours, also when someone else wrote it.
The same is true for a pull request that you or a bot copied to a branch of your main remote, for example to run CI.
In these cases, use a local model if you do not trust the code.
Without the sandbox, Pulldemon spends a login or a key only on your own changes.

## In the background service

The service works for everyone in your repositories, so it asks only where a change comes from.

| Where it comes from | Plan login | API key | Local model |
| --- | --- | --- | --- |
| A branch of the repository | Yes | Yes | Yes |
| A fork, or someone outside the repository | No | Yes | Yes |

Only people and apps that can push to the repository have a branch in it. That includes a bot such as Renovate.
When someone asks in a comment, that person counts too. A visitor's question on your pull request counts as one from outside.
Owners, members and collaborators are inside, and so is everyone who can push.
A label is an order too: when you label the issue of a visitor, that issue counts as inside.
A job that you start at a terminal with `pulldemon submit` counts as inside.
In CI it counts only in a run after a push, a schedule, a dispatch or a release, and only without `--pr` or `--issue`.
Any other job that you submit from CI needs an API key or a local model.

### Take an account off

To keep your plan login away from an account, add its GitHub login to your own profile:

```yaml
planLoginNotFor: ['renovate[bot]']
```

This counts for each change that the account writes, pushes, or asks for. `pulldemon status` shows the list.
Without an API key or a local model, such a pull request gets no review.

### Review changes from outside

In the service, Claude Code and Antigravity always use your plan login, so they never work on changes from outside.
For those, install OpenCode, and add an API key and a model to `~/.config/pulld/daemon.env`:

```bash
OPENAI_API_KEY=<your key>
PULLD_OPENCODE_MODEL=openai/gpt-5.5
```

A local model works too. Then start the service again.
A job for a change from outside gets no shell. So a repair can write a patch, but it cannot run the tests itself.

### Let a maintainer allow one commit from outside

This is off by default. Turn it on in your own profile. No repository can turn it on.

```yaml
planLoginForLabeledChanges: true
```

Your plan login then also reviews a change from outside, after a maintainer adds the label `pulld:review` to it.
The label counts for one commit. After a new push, take the label off and add it again.
Pulldemon asks GitHub who set the label. It must be a person with write access. A label from an app does not count.
The repository needs [pulld-commands.yml](../../examples/workflows/pulld-commands.yml), because GitHub's own event says which commit the label was for.
The review only reads, and only the one login is open to it. So this needs a Bubblewrap sandbox for each job, or util-linux 2.40 or later in an outer sandbox. Else it stays off, and the log of the service says so.

### Without a key or a local model

The pull request says **Not reviewed** and why. The check is grey: it does not block the merge, and it does not count as a review.
With the Action, a repair or a question gets one sentence as an answer.
The GitHub App writes only in its check, so there a question in a thread gets no answer.
After a failed CI run, nobody asked, so the sentence is only in the log.
`pulldemon status` shows `claude (ready, not for changes from outside)`.

The check stays red in these cases, because GitHub can merge after a grey check:

- An earlier review found a problem, or GitHub did not say what it found.
- Auto-merge may be on, and no person turned it on.
- You use the Action, and `classifierMode` is `enforce`.

When GitHub does not say where a change comes from, the check is red too. Run the review again.
After you turn auto-merge off, also run the review again.

The Pulldemon Action says where a change comes from, from version 0.29.1.
With an older one, the service does not use your plan login. Without a key or a local model, the check is then red and asks you to update the Action.
