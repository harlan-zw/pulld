# Run your first review

Review a change on your machine before anyone else sees it. Nothing is posted to GitHub.

From 0.29.0, you can use the Claude Code login that you already have. You need no API key.

## What you need

- Node.js 24 or later, and a Git repository.
- Linux, [a Mac](#on-a-mac), or [Windows with WSL2](#on-windows).
- On Linux and WSL2: Bubblewrap. Install it with `sudo apt install bubblewrap`, or use your own package manager.
  Ubuntu 24.04 needs [one more step](limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- [Claude Code](https://claude.com/claude-code), signed in. If you are not, run `claude auth login`.

You do not use Claude Code? [Use your ChatGPT login](#use-your-chatgpt-login), or [a model on your machine](#use-a-model-on-your-machine).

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
| Neither | Nothing. It names your newest open pull request, or your last commit |

Pulldemon does not review new files that Git does not track. Run `git add` on them first.

To review the last commit, use `--base`.

```bash
npx pulldemon review --base HEAD~1
```

With Claude Code, Pulldemon starts Claude's own `/code-review`. The review can read your files, but it cannot run commands.
Every other AI model gets Pulldemon's own instructions. Claude gets them too when your `.pulld.yaml` sets `reviewPrompt` or `classifierMode: enforce`.

When an earlier review of the pull request found problems, Pulldemon asks Claude one more short question: is each problem fixed? This uses a little more of your plan. It uses Sonnet, unless you chose a model.

## Read the result

The first line says what to do.

| First line | What it means |
| --- | --- |
| `No problems found.` | Nothing to fix |
| `No blocking problems found. 1 smaller problem.` | Nothing that must hold the merge. The reviewer stands behind the smaller one, so read it before you merge |
| `No problems found. 1 optional note.` | The note is a small remark, or the reviewer is not sure |
| `No problems found in the part reviewed.` | The same, but the review did not see all of your work. The next line names the rest |
| `No important problems found. Claude left out smaller ones.` | Nothing important to fix. Claude does not list the small problems |
| `Fix 1 problem before you push.` | The review shows the place, the reason and a fix |
| `Please check 1 possible problem.` | It could be serious, but the reviewer could not confirm it |
| `Please read deploy.yml yourself.` | A mistake in this file could do real harm, so a person should read it |
| `Please read what the reviewer wrote.` | Its words can say more than its list |
| `Please run the review again.` | A part of it is missing, for example because time ran out. The review shows the rest |
| `Please read the rest yourself.` | The change was too large, or a part was left out. The review names it |
| `Please check that openapi.json matches the code.` | A tool wrote this file, and it was too large to read. The rest was reviewed |

On one day we counted 27 findings that blocked nothing. 14 of them were real problems. A review can also miss a bug, and it does not run your tests.

## How Pulldemon uses your Claude login

- Pulldemon starts the Claude Code program that you installed. Each review counts toward the limits of your Claude plan.
- Claude Code sends the change, and the files that it opens, to Anthropic under your account. We receive nothing.
- Pulldemon uses your login only for your own changes. Read [whose changes count as yours](guides/whose-changes.md).
- If you also set up a key or your own model, Pulldemon uses that. To choose Claude, add `--driver claude`.
- If Claude Code is not ready, the review stops and shows the fix. It never goes to Codex, unless you [choose Codex yourself](#use-your-chatgpt-login).

Read [what the sandbox can see of your login](../COMPLIANCE.md#your-own-claude-login-in-a-local-review).

Pulldemon starts Claude's own `/code-review`. The review can read your files, but it cannot run commands.
Every other AI model gets Pulldemon's own instructions. Claude gets them too when your `.pulld.yaml` sets `reviewPrompt` or `classifierMode: enforce`.

## On a Mac

Pulldemon uses the sandbox that macOS has, so you install nothing for it.
We have tested this on hosted Macs with macOS 15 and 26, and with a made-up Claude login.
**A real Claude login on a real Mac is not tested yet.**

Run this first. It opens your login inside the sandbox, and it does not use your plan.

```bash
npx pulldemon doctor
```

Then [tell us what it says](https://github.com/harlan-zw/pulld/issues/new). The output holds no login.

- Over SSH, macOS keeps your Keychain locked. Run `security unlock-keychain` first.
- You can use a token instead of the saved login. Run `claude setup-token`, then set `CLAUDE_CODE_OAUTH_TOKEN` to what it prints. The sandbox then never opens your Keychain.
- Codex and Antigravity do not work on a Mac yet. The background service cannot use a Claude login there.

## On Windows

Install Node.js, Git, Bubblewrap and Claude Code inside WSL2, and keep your repository there.
We have tested Ubuntu 24.04 in WSL2 with a made-up Claude login. We have not tested a real login there, a ChatGPT login, or a repository under `/mnt/c`.

## Use your ChatGPT login

From 0.29.0, this works on Linux. It does not work on a Mac yet. You need no API key.
Install [Codex](https://learn.chatgpt.com/docs/codex/cli) 0.147.0 or newer, and sign in with `codex login`.

```bash
npx pulldemon review --driver codex
```

- Each review counts toward the limits of your ChatGPT plan.
- If you do not use Claude Code, you can leave out `--driver codex`. The first line then says that your code goes to OpenAI.
- If Claude Code is installed, Claude comes first. If it is not ready, the review stops, so add `--driver codex` to use Codex.
- One review runs at a time. A second one waits for up to 10 minutes.
- Your login stays with Codex. The commands that Codex runs cannot read it or use the network.
- The same rules decide [which changes count as yours](guides/whose-changes.md).

If you have set `OPENAI_API_KEY`, Pulldemon chooses the key. To use your ChatGPT login, leave the key out:

```bash
env -u OPENAI_API_KEY npx pulldemon review --driver codex
```

Read [how Pulldemon protects this login](../COMPLIANCE.md#your-own-chatgpt-login-in-a-local-review).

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
