# Limits and failures

What Pulldemon does not do, and what to try when a review fails.

## What it does not do

- It does not run your tests or your code during a local review.
- It does not find every bug. No AI reviewer does.
- It does not approve or merge, unless you turn that on in the full GitHub setup.
- It cannot review while your machine is off.
- It does not run on Windows without WSL2.

## Size limits

| Limit | What happens |
| --- | --- |
| A diff over 120,000 characters | Pulldemon marks the review incomplete |
| A diff over 64,000 characters, with a local model | Pulldemon refuses it. Review a smaller change |
| A rule file over 4,000 characters | The model reads the first 4,000 |
| A review over 5 minutes | Pulldemon stops it |

An incomplete review never says **Ready**.

## When a review fails

Run `npx pulldemon doctor` first. It checks most of these.

| Message | Do this |
| --- | --- |
| `Local reviews require a working OS sandbox.` | Install Bubblewrap on Linux. On Ubuntu, install the package from `apt`, because Ubuntu blocks other copies |
| `No configured agent provider is ready for a local review.` | [Set up an AI model](first-review.md#what-you-need) |
| `Cannot detect a default base branch` | Name the branch: `npx pulldemon review --base main` |
| `No changes to review` | Commit or edit a file. For the last commit, add `--base HEAD~1` |
| `Can't review yet` | Follow the steps under the message. It names the setting or the login to fix |
| `Failed to inspect PR` | Check `gh auth status`, and that you can open the pull request |
| `Refusing to post stale review` | Someone pushed during the review. Run it again |

Your AI provider sets its own usage limits. When you reach one, wait for the reset or choose another model with `--driver`.

## Get help

Ask on [Discord](https://discord.gg/275MBUBvgP) or [open an issue](https://github.com/harlan-zw/pulld/issues/new).
Include the command, the message and the output of `npx pulldemon doctor`. Remove private code first.
Report a security problem [in private](https://github.com/harlan-zw/pulld/security/advisories/new).
