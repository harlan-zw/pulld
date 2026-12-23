# Review a pull request

Review a pull request on a public or private repository. Pulldemon posts nothing until you ask.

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

## Whose pull request is it?

Your Claude login and your API keys are for your own work. A model on your machine can review any change.

| Who opened it | Claude login | API key | Model on your machine |
| --- | --- | --- | --- |
| You, from a branch of the same repository | Yes | Yes | Yes |
| A teammate or a bot | No | After you turn it on | Yes |
| Anyone, from a fork | Never | After you turn it on | Yes |

[Choose whose changes you review](guides/whose-changes.md) shows the settings, and how Pulldemon knows whose change it is.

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

[Watch your pull requests](watch.md) reviews each push from your own machine. Start there.

To review through GitHub Actions, with a bot name and a check, follow [Connect GitHub](guides/connect-github.md).
