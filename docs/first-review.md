# Run your first review

Review a change on your machine before anyone else sees it. Nothing is posted to GitHub.

## What you need

- Node.js 24 or later, and a Git repository.
- On Linux: Bubblewrap. Install it with `sudo apt install bubblewrap`, or use your own package manager.
- On macOS: nothing more. Pulldemon uses the sandbox that macOS includes.
- One AI model. Pick one below.

### Use a model on your machine

Start [Ollama](https://ollama.com) and name a model that you have installed.

```bash
export PULLD_HTTP_BASE_URL=http://127.0.0.1:11434
export PULLD_HTTP_MODEL=qwen2.5-coder:32b
```

Your code stays on your machine. The model reads the change and your rule files, such as `AGENTS.md`. It cannot open other files.

### Use OpenCode with an API key

Install [OpenCode](https://opencode.ai) and set the key for your model provider. For example:

```bash
export OPENAI_API_KEY=your-key
```

`ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` and `OPENROUTER_API_KEY` work too.
The model can read the other files in your repository. Your provider bills you for each review.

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
A review can miss a bug, and it does not run your tests.
