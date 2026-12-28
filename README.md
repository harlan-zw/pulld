<p align="center">
  <a href="https://pulld.dev">
    <img src="https://pulld.dev/brand/github-banner.jpg" alt="Pulldemon" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://pulld.dev"><img alt="pulld.dev" src="https://img.shields.io/badge/site-pulld.dev-111316?style=flat&labelColor=1b2130&color=5BE4A8"></a>
  <a href="https://www.npmjs.com/package/pulldemon"><img alt="npm version" src="https://img.shields.io/npm/v/pulldemon?style=flat&color=555b66&labelColor=1b2130"></a>
  <a href="https://github.com/harlan-zw/pulld/releases"><img alt="GitHub release" src="https://img.shields.io/github/v/release/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130"></a>
  <a href="https://github.com/harlan-zw/pulld/blob/main/LICENSE.md"><img alt="license" src="https://img.shields.io/github/license/harlan-zw/pulld?style=flat&color=555b66&labelColor=1b2130"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-%3E%3D24-555b66?style=flat&labelColor=1b2130">
</p>

**Open source AI code review for GitHub pull requests, on your own machine.**
A self-hosted alternative to CodeRabbit and Greptile. MIT licensed, and free on private repos.

<a href="https://github.com/harlan-zw/pulld/pull/401#issuecomment-8053066399">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://pulld.dev/brand/review-comment-dark.png">
    <img src="https://pulld.dev/brand/review-comment-light.png" alt="A Pulldemon comment on a pull request. It says: Fix 2 problems before you merge. SQL injection in order search, and a coupon percent that is never divided by 100. Each one names the file, the line and the fix." width="793">
  </picture>
</a>

This is a real comment on a small test shop. We put two bugs in the change on purpose, and Pulldemon found both. [Read it on GitHub](https://github.com/harlan-zw/pulld/pull/401#issuecomment-8053066399).

## Try it

### Review a change

You need Node.js 24 and [Claude Code](https://claude.com/claude-code), signed in. You need no API key.
It works on Linux and in WSL2, with Bubblewrap. On a Mac it is new: a real Claude login is not tested there yet.
Run this in a Git repository with a change.

```bash
npx pulldemon review
```

The result stays in your terminal. Nothing is posted.
From 0.29.0, Pulldemon runs the Claude Code that you installed, on your own Claude plan. The limits of your plan apply.
Claude Code sends the change and the files it opens to Anthropic, under your account. We receive nothing.

[Run your first review](https://pulld.dev/docs/first-review/) explains each step.
A [ChatGPT login](https://pulld.dev/docs/first-review/#use-your-chatgpt-login) works too, on Linux. So does [a model on your own machine](https://pulld.dev/docs/first-review/#use-a-model-on-your-machine).

To review your pull request, sign in to the GitHub CLI. Add `--post` to leave the result as a comment.

```bash
npx pulldemon review --pr 123
```

### See what is left on a pull request

Start with the comments you already have. This Claude Code plugin checks each problem against the newest commit.

You need Claude Code, Git, Node.js 20, and the [GitHub CLI](https://cli.github.com) signed in with `gh auth login`. It works on Linux and on a Mac.

```bash
claude plugin marketplace add harlan-zw/pulld
claude plugin install pulldemon@pulldemon
```

Then open Claude Code in your repository. Type `/pulldemon:left 123`, with the number of your pull request.
Claude Code sends the comments and the code to Anthropic, under your account. We receive nothing.
[See a real answer](https://pulld.dev/docs/claude-code-plugin/#read-the-answer).

## What it does not do

- It does not find every bug, and it does not run your tests.
- It does not approve or merge, unless you turn that on.
- It uses your Claude or ChatGPT login only for your own changes, never for a fork.
- It cannot review while your machine is off.
- A real Claude login on a real Mac is not tested yet. We have used a made-up one on hosted Macs.
- On Windows, reviews need WSL2.

See [all limits, and what to do when a review fails](https://pulld.dev/docs/limits-and-failures/).

## Where your code goes

You own the code, the machine and the rules. The AI model still belongs to its provider, unless you run your own.

When you review from your terminal, your AI provider receives the change. We receive nothing.
Automatic reviews pass through a relay. It can read the instructions, the log lines, the test output, the findings and any proposed fix, and these contain code.
[See what each party receives](https://pulld.dev/docs/where-your-code-goes/).

## Price

Free, on every repository. Your AI provider may charge you for the model.

Each review links to Pulldemon once. A [one-time key](https://pulld.dev/#license) removes our name, logo and link. It costs US$49 plus applicable tax. Every feature works without it.

## Docs

- [Run your first review](https://pulld.dev/docs/first-review/)
- [Review a pull request](https://pulld.dev/docs/review-a-pull-request/)
- [Use the Claude Code plugin](https://pulld.dev/docs/claude-code-plugin/)
- [Get a review on every pull request](./docs/guides/connect-github.md)
- [Remove it completely](https://pulld.dev/docs/remove/)
- [All guides](./docs/guides/README.md)

## Help

Ask on [Discord](https://discord.gg/275MBUBvgP) or [open an issue](https://github.com/harlan-zw/pulld/issues).
Report a security problem [in private](./SECURITY.md).

Made by [Harlan Wilton](https://harlanzw.com), with help from his [sponsors](https://github.com/sponsors/harlan-zw). [MIT](./LICENSE.md)
