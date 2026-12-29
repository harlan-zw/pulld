# Where your code goes

Your code goes to the AI model that you choose. We do not receive it when you review from your terminal.

## When you review from your terminal

| Who | What they receive |
| --- | --- |
| Your AI provider | The change, your rule files, and any other files the model opens. With `--pr`, also the title and description |
| GitHub | Nothing, unless you add `--post`. Then it receives one comment |
| Us | Nothing. The command sends us no code, login or usage data |

From 0.29.0, you can review with your own Claude or ChatGPT login. Your AI provider is then Anthropic or OpenAI. Pulldemon does not read, copy or send that login.
With a model on your own machine, there is no AI provider and your code does not leave.
`npx` downloads Pulldemon from npm.

Your AI provider handles your code under your account and its terms.
**Some personal plans may use your code to train models. Check that setting before you review private code.**

Pulldemon leaves out files that usually hold secrets, such as `.env`, `.npmrc` and private keys.
It cannot spot every secret in ordinary code.

## When you connect GitHub

Automatic reviews pass through a relay. This is a small server that hands each review to your machine.
You can use ours at `relay.pulld.dev`, or [run your own](guides/self-host.md).

This is what our relay sees when you follow [Connect GitHub](guides/connect-github.md):

| Data | Can we read it? | Deleted |
| --- | --- | --- |
| The files in your repository | No. GitHub Actions encrypts them for your machine | 15 minutes after upload |
| The repository name, the pull request title and the names of changed files | Yes | 24 hours after the review ends |
| The instructions, log lines and findings of the review. They can quote your code | Yes | 24 hours after the review ends |
| With the full setup: test output and proposed fixes, which are code | Yes | 24 hours after the job ends |
| The name of your computer, and your GitHub account name and number | Yes | 30 days after you last use the relay |
| Your Claude, ChatGPT or other AI login | It is never sent | |

We started the 30 days at the end of 2026. If you stopped using the relay before that, [we still have both](remove.md#on-our-relay).

The encryption needs your public key. **Connect GitHub** sets it for you, in the variable `PULLD_PUBLIC_KEY`.
Cloudflare runs the relay for us. It keeps request logs, which can hold IP addresses, for up to 7 days.

If you do not want us to see those details, run your own relay or review from your terminal.

## What a review can touch

The model works in a sandbox on a copy of the files. It cannot change your repository.
Read [how the sandbox works](guides/sandbox.md).
