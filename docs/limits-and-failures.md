# Limits and failures

What Pulldemon does not do, and what to try when a review fails.

## What it does not do

- It does not run your tests or your code during a local review.
- It does not find every bug. No AI reviewer does.
- It does not approve or merge, unless you turn that on in the full GitHub setup.
- It cannot review while your machine is off.
- From 0.29.0, it can use your Claude or ChatGPT login. It does that only for [your own changes](guides/whose-changes.md), never for a fork.
- A real Claude login on a real Mac is not tested yet. [On a Mac](first-review.md#on-a-mac) has the details. Codex and Antigravity do not work there.
- Does your company set a proxy for Claude Code? Then Claude Code 2.1.292 and 2.1.311 can still lose an old login in `pulldemon auth` and `pulldemon start`, or when Anthropic refuses to renew it twice. Run `claude update`.
- On a Mac, a proxy that your company sets for Claude Code could still sign you out of it. We could not test that yet. If it happens, run `claude auth login`.
- On Windows, reviews need WSL2.

## Size limits

| Limit | What happens |
| --- | --- |
| A diff over 120,000 characters, in a local review | The review is complete only when Pulldemon saw that Claude read every line. Else it says so, and names the files. Codex does not show what it read |
| A diff over 120,000 characters, in a review by GitHub Actions | The reviewer gets all of it. We cannot confirm that it read all of it, so the comment says so. It never turns on auto-merge |
| A diff over 512 KB | The review asks you to read the rest yourself, and names the files that it left out |
| A diff over 64,000 characters, with a local model | Pulldemon refuses it. Review a smaller change |
| A rule file over 4,000 characters | The model reads the first 4,000 |
| A first pass over its time limit | Pulldemon stops it. If Claude's own review had listed problems by then, you see them, and the review asks you to run it again |
| A security pass over the same limit | The review asks you to run it again. Only some changes get this second pass |
| A security pass on a change that is already blocked | It does not run, and the review says so. It runs when the problems are fixed |

The time limit is 5 minutes, plus 1 minute for each 100 changed lines, up to 30 minutes.
A review that missed a part never says only `No problems found.`

## When a review fails

Run `npx pulldemon doctor` first. It checks most of these.

| Message | Do this |
| --- | --- |
| `Bubblewrap is not installed.` | Install it: `sudo apt install bubblewrap` |
| `Bubblewrap, the sandbox for reviews, is installed, but AppArmor blocks it.` | Follow [these steps](#ubuntu-2404-blocks-the-sandbox) |
| `The sandbox for reviews can't start inside this container.` | Run the review on the machine itself |
| `No AI provider is set up.` | [Sign in to Claude Code](first-review.md#what-you-need), [use your ChatGPT login](first-review.md#use-your-chatgpt-login), or [a model on your machine](first-review.md#use-a-model-on-your-machine) |
| `Claude Code is not signed in.` | Run `claude auth login` |
| `Your Keychain is locked` | On a Mac, run `security unlock-keychain` |
| `Claude Code cannot open your login inside the sandbox.` | On a Mac, run `claude setup-token`. Set `CLAUDE_CODE_OAUTH_TOKEN` to what it prints |
| `Your Claude Code is too old to say` | Run `claude update` |
| `Codex is not signed in.` | Run `codex login` |
| `is too old for this review` | For Codex, run `codex update`. For Claude Code, run `claude update` |
| `Your version of Codex does not know a setting` | Run `codex update` |
| `With an API key, Codex cannot read files on this system` | Run the command in the message to use your ChatGPT login, or add `--driver claude` |
| `Codex could not reach OpenAI.` | Check your network or proxy. Then run the review again |
| `You set up …, but it is not ready.` | Start that model or fix that key. To use your Claude login instead, add `--driver claude` |
| `opened this pull request` | It is not yours, so Pulldemon does not use your Claude or ChatGPT login. [Use a model on your machine](first-review.md#use-a-model-on-your-machine), or [turn on your API key](guides/whose-changes.md#your-settings) |
| `that you may not have written` | Read that code. If you trust it, run the command in the message. Read [whose changes count as yours](guides/whose-changes.md) |
| `Set PULLD_OPENCODE_MODEL to a provider and model` | OpenCode needs a model that you have a key for: `export PULLD_OPENCODE_MODEL=openai/gpt-5.5` |
| `This folder is not a Git project` | Go to the folder of your project, then run it again |
| `Git does not open this folder` | Run `git status`. Git says why, for example because another user owns the folder |
| `This project has no commit yet` | Commit your work first |
| `Cannot find a main or master branch` | Name the branch to compare with: `npx pulldemon review --base develop` |
| `No changes to review` | Run the command on the next line. It names your newest open pull request, or your last commit |
| `The GitHub CLI is not signed in` | Run `gh auth login`, then try again |
| `GitHub did not find pull request` | Check the number, and that you can open the pull request |
| `does not say which server it is for` | Your token is for a company server. Name the server, for example: `export GH_HOST=github.example.com` |
| `Pulldemon read only the diff` | The same line names the reason, such as the size of the repository. The review is still useful, but it cannot see the code around a change |
| `The review was not posted` | The same line says why. If someone pushed during the review, run it again. The review itself is in your terminal |
| `PR diff exceeds the HTTP agent provider limit` | The change is too large for a local model. Review a smaller change |
| `Time ran out after … minutes` | Run the review again, or review a smaller change. A faster model helps too |
| `Partial review` | The same line says what is missing. Run the review again |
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
