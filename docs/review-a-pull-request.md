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
| You | Yes | Yes | Yes |
| A teammate or a bot | No | After you turn it on | Yes |
| Anyone, from a fork | Never | After you turn it on | Yes |

Turn it on in your own settings file, `~/.config/pulld/profile.yaml`. Pulldemon never reads these lines from a repository.

```yaml
# Whose changes your API keys may review.
allowKeyFor: [teammates, bots, forks]
# Accounts whose pull requests count as yours, such as your own agent.
mine: ['my-agent[bot]']
```

On a public repository, Pulldemon ignores `mine`, because strangers can write the issues that an agent works from.
To accept that risk, add `mineOnPublicRepos: true`.

## Post the result

```bash
npx pulldemon review --pr 123 --post
```

Pulldemon posts one comment from your own GitHub account. The comment says that a machine wrote it.
If someone pushes during the review, Pulldemon posts nothing and tells you to run it again.

## Set your own rules

Add a `REVIEW.md`, `AGENTS.md` or `CLAUDE.md` file to the repository. Pulldemon gives it to the model with each review.
It reads the rules from the branch you merge into. A pull request cannot change the rules for its own review.

`.pulld.yaml` holds the other settings. See [Configure workflows](guides/workflows.md).

## Review every pull request

[Watch your pull requests](watch.md) reviews each push from your own machine. Start there.

To review through GitHub Actions, with a bot name and a check, follow [Connect GitHub](guides/connect-github.md).
