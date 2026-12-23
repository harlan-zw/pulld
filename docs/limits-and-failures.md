# Limits and failures

What Pulldemon does not do, and what to try when a review fails.

## What it does not do

- It does not run your tests or your code during a local review.
- It does not find every bug. No AI reviewer does.
- It does not approve or merge, unless you turn that on in the full GitHub setup.
- It cannot review while your machine is off.
- Nobody has tried a real Claude login on a Mac yet. We tested it with a made-up one. If you try it, [tell us](https://github.com/harlan-zw/pulld/issues/new) what `npx pulldemon doctor` says.
- On Windows, it needs WSL2.

## Size limits

| Limit | What happens |
| --- | --- |
| A diff over 120,000 characters | Pulldemon marks the review incomplete |
| A diff over 64,000 characters, with a local model | Pulldemon refuses it. Review a smaller change |
| A rule file over 4,000 characters | The model reads the first 4,000 |
| A first pass over 5 minutes | Pulldemon stops the review |
| A security pass over 5 minutes | Pulldemon marks the review incomplete. Only some changes get this second pass |

An incomplete review never says **Ready**.

## When a review fails

Run `npx pulldemon doctor` first. It checks most of these.

| Message | Do this |
| --- | --- |
| `Bubblewrap is not installed.` | Run the command in the message |
| `Bubblewrap is installed, but AppArmor blocks it.` | Run the command in the message, or follow [these steps](#ubuntu-2404-blocks-the-sandbox) |
| `No AI provider is set up.` | [Set up an AI model](first-review.md#what-you-need) |
| `You set up …, but it is not ready.` | Start that model, or add `--driver claude` to use your Claude login |
| `a commit that you may not have written` | If you have read that code and trust it, run the command in the message. Read [whose changes count as yours](guides/whose-changes.md) |
| `Set PULLD_OPENCODE_MODEL to a provider and model` | OpenCode needs a model that you have a key for: `export PULLD_OPENCODE_MODEL=openai/gpt-5.5` |
| `Cannot detect a default base branch` | Name the branch: `npx pulldemon review --base main` |
| `No changes to review` | Commit or edit a file. For the last commit, add `--base HEAD~1` |
| `Failed to inspect PR` | Check `gh auth status`, and that you can open the pull request |
| `Refusing to post stale review` | Someone pushed during the review. Run it again |
| `PR diff exceeds the HTTP agent provider limit` | The change is too large for a local model. Review a smaller change |
| `it took longer than 5 minutes` | Review a smaller change, or try a faster model |
| `The structured review was cut off or malformed` | The model did not finish its answer. Run it again, or try a larger model |

Your AI provider sets its own usage limits. When you reach one, wait for the reset or choose another model with `--driver`.

### Ubuntu 24.04 blocks the sandbox

Ubuntu 24.04 installs Bubblewrap, but does not let it run. Turn on the rule that Ubuntu ships for it.

```bash
sudo apt install apparmor-profiles
sudo ln -s /usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap
sudo systemctl reload apparmor
```

Then run `npx pulldemon doctor` again. The sandbox line says `[PASS]`.

## Get help

Ask on [Discord](https://discord.gg/275MBUBvgP) or [open an issue](https://github.com/harlan-zw/pulld/issues/new).
Include the command, the message and the output of `npx pulldemon doctor`. Remove private code first.
Report a security problem [in private](https://github.com/harlan-zw/pulld/security/advisories/new).
