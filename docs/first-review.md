# Run your first review

Review a change on your machine before anyone else sees it. Nothing is posted to GitHub.

From 0.29.0, you can use the Claude Code login that you already have. You need no API key.

## What you need

- Node.js 24 or later, and a Git repository.
- Linux, or [Windows with WSL2](#on-windows). Reviews do not work on a Mac yet. The [Claude Code plugin](claude-code-plugin.md) does.
- Bubblewrap. Install it with `sudo apt install bubblewrap`, or use your own package manager.
  Ubuntu 24.04 needs [one more step](limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- [Claude Code](https://claude.com/claude-code), signed in. If you are not, run `claude auth login`.

You do not use Claude Code? [Use a model on your machine](#use-a-model-on-your-machine).

## Review a change

Run this in your repository.

```bash
npx pulldemon review
```

If you installed Pulldemon before, `npx` starts that older copy. Update it first with `npm install --global pulldemon@latest`.

The result stays in your terminal. Pulldemon picks the change like this:

| You have | It reviews |
| --- | --- |
| Commits that are not on the main branch | Those commits, without your uncommitted edits |
| Only uncommitted edits | Your staged and unstaged edits |
| Neither | Nothing. It tells you how to review the last commit |

Pulldemon does not review new files that Git does not track. Run `git add` on them first.

To review the last commit, use `--base`.

```bash
npx pulldemon review --base HEAD~1
```

## Read the result

| It says | It means |
| --- | --- |
| **No problems found.** | The reviewer listed nothing to fix |
| **No problems found in the part reviewed.** | The same, but a part was not reviewed |
| **Review** | A person should read the change too, also when no problem was found |
| **Blocking findings** | Problems to fix before you merge |
| **Follow-ups** | Smaller problems. They can wait |
| **Partial review** | A part of the review is missing, for example because time ran out. More problems may be there. Run it again |

A partial review is never **Ready**.
A review can miss a bug, and it does not run your tests.

## How Pulldemon uses your Claude login

- Pulldemon starts the Claude Code program that you installed. Each review counts toward the limits of your Claude plan.
- Claude Code sends the change, and the files that it opens, to Anthropic under your account. We receive nothing.
- Pulldemon uses your login only for your own changes. Read [whose changes count as yours](guides/whose-changes.md).
- If you also set up a key or your own model, Pulldemon uses that. To choose Claude, add `--driver claude`.

Read [what the sandbox can see of your login](../COMPLIANCE.md#your-own-claude-login-in-a-local-review).

Pulldemon starts Claude's own `/code-review`. The review can read your files, but it cannot run commands.
Every other AI model gets Pulldemon's own instructions. Claude gets them too when your `.pulld.yaml` sets `reviewPrompt` or `classifierMode: enforce`.

## On Windows

Install Node.js, Git, Bubblewrap and Claude Code inside WSL2, and keep your repository there.
We have tested Ubuntu 24.04 in WSL2 with a made-up Claude login. We have not tested a real login there, or a repository under `/mnt/c`.

## Use a model on your machine

Your code then stays on your machine, and you need no account.
Start [Ollama](https://ollama.com) and name a model that you have installed.

```bash
export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
export PULLD_HTTP_MODEL=qwen2.5-coder:32b
npx pulldemon review
```

The model reads the change and your rule files, such as `AGENTS.md`. It cannot open other files.

## Check your setup

```bash
npx pulldemon doctor
```

`doctor` checks Node.js, the sandbox and your AI model. It sends no code.
A `[FAIL]` line names the problem and the fix. You can ignore a `[SKIP]` line.

## Ask your coding agent

Your coding agent can run the review for you. Install the skill in your project.

```bash
npx skills add harlan-zw/pulld --skill pulld-review
```

Then start a new chat in that project and ask.

> Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.
