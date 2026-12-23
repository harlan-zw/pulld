# Run your first review

Review a change on your machine before anyone else sees it. Nothing is posted to GitHub.

## What you need

- Node.js 24 or later, and a Git repository.
- Linux, a Mac, or Windows with WSL2.
- On Linux and WSL2: Bubblewrap. Install it with `sudo apt install bubblewrap`, or use your own package manager.
  Ubuntu 24.04 needs [three more commands](limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- An AI model. Pick one below.

### Use your Claude login

You need no API key. On a Mac or in WSL2, read [the notes below](#on-a-mac) first.

```bash
claude auth login
```

Skip that command if you already use Claude Code. Pulldemon runs the Claude Code program that you have installed.
Each review counts toward the limits of your Claude plan.

Pulldemon uses your login only for changes that are yours. Read [whose changes count as yours](guides/whose-changes.md) and [what enters the sandbox](../COMPLIANCE.md#your-own-claude-login-in-a-local-review).
If you also set up a model or a key, Pulldemon uses that. If it is not ready, the review stops. To choose Claude, add `--driver claude`.

#### On a Mac

We have tested this with a made-up login only. Nobody has confirmed a real one yet.
Run `npx pulldemon doctor`. It opens your login inside the sandbox and does not use your plan. Then [tell us what it says](https://github.com/harlan-zw/pulld/issues).

- macOS keeps the Keychain locked over SSH. Run `security unlock-keychain` first.
- You can use a token instead of the saved login. Run `claude setup-token`, then set `CLAUDE_CODE_OAUTH_TOKEN` to what it prints. The sandbox then never opens your Keychain.
- Codex and Antigravity do not work on a Mac yet. macOS lets an agent with a shell read secrets from your other programs.

#### On Windows

Install Node.js, Git, Bubblewrap and Claude Code inside WSL2.
We have tested Ubuntu 24.04 there with a made-up login. We have not tested a real login, or a repository under `/mnt/c`.

### Use your ChatGPT login

This works on Linux. Install [Codex](https://learn.chatgpt.com/docs/codex/cli), then sign in. You need no API key.

```bash
codex login
npx pulldemon review --driver codex
```

Skip the first command if you already use Codex. Each review counts toward the limits of your ChatGPT plan, and one review runs at a time.
Pulldemon uses this login only for a review that you start yourself.

Your login stays with Codex. The commands that Codex runs cannot read it or use the network. Read [how Pulldemon checks that](../COMPLIANCE.md#your-own-chatgpt-login-in-a-local-review).
The same rules decide [which changes count as yours](guides/whose-changes.md).

### Use a model on your machine

Start [Ollama](https://ollama.com) and name a model that you have installed.

```bash
export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
export PULLD_HTTP_MODEL=qwen2.5-coder:32b
```

Your code stays on your machine. The model reads the change and your rule files, such as `AGENTS.md`. It cannot open other files.

## Check your setup

```bash
npx pulldemon doctor
```

`doctor` checks Node.js, the sandbox and your AI model. It sends no code.
A `[FAIL]` line names the problem and the fix. You can ignore a `[SKIP]` line.

## Review a change

Run this in your repository.

```bash
npx pulldemon review
```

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

A finding that says **Blocking** is a problem to fix before you merge. A **Follow-up** can wait.
A **Partial review** has a part that Pulldemon could not read. It names that part, shows the rest, and is never Ready. Run it again to get a complete review.
A review can miss a bug, and it does not run your tests.

## Ask your coding agent

Your coding agent can run the review for you. Install the skill in your project.

```bash
npx skills add harlan-zw/pulld --skill pulld-review
```

Then start a new chat in that project and ask.

> Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.
