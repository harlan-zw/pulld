# Run your first review

Review a change on your machine before anyone else sees it. Nothing is posted to GitHub.

## What you need

- Node.js 24 or later, and a Git repository.
- Linux, or Windows with WSL2. Reviews do not work on a Mac yet. The [Claude Code plugin](claude-code-plugin.md) does.
- Bubblewrap. Install it with `sudo apt install bubblewrap`, or use your own package manager.
  Ubuntu 24.04 needs [three more commands](limits-and-failures.md#ubuntu-2404-blocks-the-sandbox).
- An AI model. Pick one below.

### Use your Claude login

This works on Linux. You need no API key.

```bash
claude auth login
```

Skip that command if you already use Claude Code. Pulldemon runs the Claude Code program that you have installed.
Each review counts toward the limits of your Claude plan.

Pulldemon uses your login only for changes that are yours. Read [whose changes count as yours](guides/whose-changes.md) and [what enters the sandbox](../COMPLIANCE.md#your-own-claude-login-in-a-local-review).
If you also set up a model or a key, Pulldemon uses that. If it is not ready, the review stops. To choose Claude, add `--driver claude`.

### Use your ChatGPT login

This works on Linux. Install [Codex](https://learn.chatgpt.com/docs/codex/cli), then sign in. You need no API key.

```bash
codex login
npx pulldemon review --driver codex
```

Skip the first command if you already use Codex. Each review counts toward the limits of your ChatGPT plan, and one review runs at a time.

Your login stays with Codex. The commands that Codex runs cannot read it or use the network. Read [how Pulldemon checks that](../COMPLIANCE.md#your-own-chatgpt-login-in-a-local-review).
The same rules decide which changes count as yours.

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
| Neither | Nothing. It names your newest open pull request, or your last commit |

Pulldemon does not review new files that Git does not track. Run `git add` on them first.

To review the last commit, use `--base`.

```bash
npx pulldemon review --base HEAD~1
```

With Claude Code, Pulldemon starts Claude's own `/code-review`. The review can read your files, but it cannot run commands.
Every other AI model gets Pulldemon's own instructions. Claude gets them too when your `.pulld.yaml` sets `reviewPrompt` or `classifierMode: enforce`.

When an earlier review of the pull request found problems, Pulldemon asks Claude one more short question: is each problem gone? This uses a little more of your plan. It uses Sonnet, unless you chose a model.

## Read the result

The first line says what to do.

| First line | What it means |
| --- | --- |
| `No problems found.` | Nothing to fix |
| `Fix 1 problem before you push.` | The review shows the place, the reason and a fix |
| `Please check 1 possible problem.` | It could be serious, but the reviewer could not confirm it |
| `Please read deploy.yml yourself.` | A mistake in this file could do real harm, so a person should read it |
| `Please read the rest yourself.` | The change was too large, or a part was left out. The review names it |

Optional notes can wait. A review can miss a bug, and it does not run your tests.

## Ask your coding agent

Your coding agent can run the review for you. Install the skill in your project.

```bash
npx skills add harlan-zw/pulld --skill pulld-review
```

Then start a new chat in that project and ask.

> Use pulld-review on my uncommitted edits with my configured provider. If setup is missing, preview the diff here.
