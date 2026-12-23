<p align="center">
  <a href="https://pulld.dev">
    <img src="./website/public/brand/github-banner.jpg" alt="Pulldemon" width="100%">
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

<a href="https://github.com/harlan-zw/pulld/pull/175#issuecomment-7739538920">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./website/public/brand/review-comment-dark.png">
    <img src="./website/public/brand/review-comment-light.png" alt="A Pulldemon comment on a pull request. It says Blocked, 1 issue to fix before merge: keep the App signing key out of PR-controlled workflows. It names the file, the line and the fix." width="793">
  </picture>
</a>

This is a real comment from one of our own pull requests. [Read it on GitHub](https://github.com/harlan-zw/pulld/pull/175#issuecomment-7739538920).

## Try it

Run this in a Git repository with a change.

```bash
npx pulldemon review
```

The result stays in your terminal. Nothing is posted.

You need Node.js 24, and Bubblewrap on Linux. Then pick a model:

- **Your Claude plan, on Linux.** Pulldemon runs Claude Code on the plan you already pay for. Your plan's limits still apply.
- **A model on your machine**, such as one in Ollama.

[Set up your first review](https://pulld.dev/docs/first-review/) takes you through it.

To review a pull request, sign in to the GitHub CLI. Add `--post` to leave the result as a comment.

```bash
npx pulldemon review --pr 123
```

## What it does not do

- It does not find every bug, and it does not run your tests.
- It does not approve or merge, unless you turn that on.
- It uses your Claude login only for your own changes, never for a fork.
- It cannot review while your machine is off.
- It does not run on Windows without WSL2.

See [all limits, and what to do when a review fails](https://pulld.dev/docs/limits-and-failures/).

## Where your code goes

You own the code, the machine and the rules. The AI model still belongs to its provider, unless you run your own.

When you review from your terminal, your AI provider receives the change. We receive nothing.
Automatic reviews pass through a relay, which can read the title, the file names and the findings.
[See what each party receives](https://pulld.dev/docs/where-your-code-goes/).

## Price

Free, on every repository. Your AI provider may charge you for the model.

Each review links to Pulldemon once. A [one-time US$49 key](https://pulld.dev/#license) removes that link and changes nothing else.

## Docs

- [Run your first review](https://pulld.dev/docs/first-review/)
- [Review a pull request](https://pulld.dev/docs/review-a-pull-request/)
- [Get a review on every pull request](./docs/guides/connect-github.md)
- [Remove it completely](https://pulld.dev/docs/remove/)
- [All guides](./docs/guides/README.md)

## Help

Ask on [Discord](https://discord.gg/275MBUBvgP) or [open an issue](https://github.com/harlan-zw/pulld/issues).
Report a security problem [in private](./SECURITY.md).

Made by [Harlan Wilton](https://harlanzw.com), with help from his [sponsors](https://github.com/sponsors/harlan-zw). [MIT](./LICENSE.md)
