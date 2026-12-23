# Review a pull request

Review any pull request that you can open, on a public or private repository. Pulldemon posts nothing until you ask.

## Before you start

[Run your first review](first-review.md), so that you know your AI model works.
Then sign in to the [GitHub CLI](https://cli.github.com).

```bash
gh auth status
```

## Review it in your terminal

Run this in the repository. Replace `123` with the number of the pull request.

```bash
npx pulldemon review --pr 123
```

You can also paste the address of the pull request.

```bash
npx pulldemon review https://github.com/owner/repo/pull/123
```

## Post the result

```bash
npx pulldemon review --pr 123 --post
```

Pulldemon posts one comment from your own GitHub account. The comment says that a machine wrote it.
If someone pushes during the review, Pulldemon posts nothing and tells you to run it again.

## Set your own rules

Add a `REVIEW.md`, `AGENTS.md` or `CLAUDE.md` file to the repository. Pulldemon gives it to the model with each review.
It reads the rules from the branch you merge into. In a review from your terminal, a pull request cannot change its own rules.

`.pulld.yaml` holds the other settings. See [Configure workflows](guides/workflows.md).

## Review every pull request

To get a review on each push, run Pulldemon as a background service and connect it through GitHub Actions.
Follow [Connect GitHub](guides/connect-github.md). Your machine must be on.
