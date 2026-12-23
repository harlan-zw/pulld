# Limits and failures

What Pulldemon does not do, and what to try when a review fails.

## What it does not do

- It does not run your tests or your code during a local review.
- It does not find every bug. No AI reviewer does.
- It does not approve or merge, unless you turn that on in the full GitHub setup.
- It cannot review while your machine is off.
- Reviews do not work on a Mac yet. The [Claude Code plugin](claude-code-plugin.md) does. On Windows, reviews need WSL2.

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
| `Local reviews require a working OS sandbox.` | Install Bubblewrap. On Ubuntu 24.04, also follow [these steps](#ubuntu-2404-blocks-the-sandbox) |
| `Bubblewrap is not installed.` | Install it: `sudo apt install bubblewrap` |
| `Bubblewrap, the sandbox for reviews, is installed, but AppArmor blocks it.` | Follow [these steps](#ubuntu-2404-blocks-the-sandbox) |
| `The sandbox for reviews can't start inside this container.` | Run the review on the machine itself |
| `No configured agent provider is ready for a local review.` | [Set up an AI model](first-review.md#what-you-need) |
| `Set PULLD_OPENCODE_MODEL to a provider and model` | From 0.28.1, OpenCode needs a model that you have a key for: `export PULLD_OPENCODE_MODEL=openai/gpt-5.5` |
| `This folder is not a Git project` | Go to the folder of your project, then run it again |
| `Git does not open this folder` | Run `git status`. Git says why, for example because another user owns the folder |
| `This project has no commit yet` | Commit your work first |
| `Cannot find a main or master branch` | Name the branch to compare with: `npx pulldemon review --base develop` |
| `No changes to review` | Run the command on the next line. It names your newest open pull request, or your last commit |
| `The GitHub CLI is not signed in` | Run `gh auth login`, then try again |
| `GitHub did not find pull request` | Check the number, and that you can open the pull request |
| `does not say which server it is for` | Your token is for a company server. Name the server, for example: `export GH_HOST=github.example.com` |
| `Pulldemon read only the diff` | The same line names the reason, such as the size of the repository. The review is still useful, but never Ready |
| `The review was not posted` | The same line says why. If someone pushed during the review, run it again. The review itself is in your terminal |
| `PR diff exceeds the HTTP agent provider limit` | The change is too large for a local model. Review a smaller change |
| `HTTP turn timed out` | The model took over 5 minutes. Try a smaller change or a faster model |
| `The structured review was cut off or malformed` | The model did not finish its answer. Run it again, or try a larger model |

Your AI provider sets its own usage limits. When you reach one, wait for the reset or choose another model with `--driver`.

### Ubuntu 24.04 blocks the sandbox

Ubuntu 24.04 installs Bubblewrap, but does not let it run. Turn on Ubuntu's own rule for it.
Copy all lines together. They work from any folder.

```bash
sudo apt update; cd "$(mktemp -d)" &&
apt-get download apparmor-profiles &&
dpkg-deb -x apparmor-profiles_*.deb . &&
sudo cp --remove-destination usr/share/apparmor/extra-profiles/bwrap-userns-restrict /etc/apparmor.d/bwrap &&
sudo apparmor_parser -r /etc/apparmor.d/bwrap; cd -
```

This turns on Ubuntu's own rule for Bubblewrap. It counts for every program that uses Bubblewrap, such as Flatpak.
Other programs do not change. It needs `sudo`, because the rule is part of the system.
Do not install the whole package. It also turns on rules that limit Samba, PHP and other programs.

Then run `npx pulldemon doctor` again. The sandbox line says `[PASS]`.

This guide had older steps with `sudo ln -s`. If you ran those, undo them, restart your machine, and copy the lines above.

Leave out the second line if you used this package before. It also deletes changes that you made to its rules.

```bash
[ -L /etc/apparmor.d/bwrap ] && sudo rm /etc/apparmor.d/bwrap
sudo apt purge apparmor-profiles
```

## Get help

Ask on [Discord](https://discord.gg/275MBUBvgP) or [open an issue](https://github.com/harlan-zw/pulld/issues/new).
Include the command, the message and the output of `npx pulldemon doctor`. Remove private code first.
Report a security problem [in private](https://github.com/harlan-zw/pulld/security/advisories/new).
