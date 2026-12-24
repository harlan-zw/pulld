# Choose whose changes you review

Your Claude login, your ChatGPT login and your API keys review your own changes. A local model reviews any change.
These rules apply from 0.29.0.

| Whose change | Claude or ChatGPT login | API key | Local model |
| --- | --- | --- | --- |
| Your own edits, or a pull request you opened from a branch of the same repository | Yes | Yes | Yes |
| A pull request from an account in your `mine` list | Yes | Yes | Yes |
| A pull request from a teammate or a bot | No | Only after you turn it on | Yes |
| A pull request from a fork | Never | Only after you turn it on | Yes |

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
