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

To review someone else's change, you do not need to check out the branch. Stay on your own branch and run the command above.

You can also paste the address of the pull request.

```bash
npx pulldemon review https://github.com/owner/repo/pull/123
```

If your company has its own GitHub server and you use `GH_ENTERPRISE_TOKEN`, paste the address, or set `GH_HOST` to the name of the server.

If you have already checked out another person's branch, install Pulldemon once, and start it without `npx`:

```bash
npm install --global pulldemon
pulldemon review
```

Your AI agent can open whole files at the newest commit of the pull request, so it can check code that the diff does not show. A model that you connect through `PULLD_HTTP_BASE_URL` gets only the diff.

Your checkout stays unchanged. If it does not hold the commit, Pulldemon downloads the commit to a private temporary folder. It deletes the folder after the review, and also when you press Ctrl+C.

A very large repository gets a review of the diff alone. The review then says that it read only the changed lines. The limits are:

- 60 seconds or 500 MB for the download
- 25,000 files and folders, or 256 MB of files
- 25 MB after packing

## Whose pull request is it?

From 0.29.0, you can review your own pull requests with your Claude or ChatGPT login. A model on your machine can review any pull request.

| Who opened it | Claude or ChatGPT login | API key | Model on your machine |
| --- | --- | --- | --- |
| You, from a branch of the same repository | Yes | Yes | Yes |
| A teammate or a bot | No | After you turn it on | Yes |
| Anyone, from a fork | Never | After you turn it on | Yes |

[Choose whose changes you review](guides/whose-changes.md) shows the settings, and how Pulldemon knows whose change it is.

## Post the result

```bash
npx pulldemon review --pr 123 --post
```

Pulldemon keeps one comment on each pull request, from your own GitHub account. The comment says that a machine wrote it.
The next review edits that comment. Every other comment stays as it is, also the one from the GitHub Action.
A review that could not cover the whole change does not clear an earlier result that blocks the merge. The comment says so, and the command ends with an error code.

If the pull request closes, gets a new commit or changes its base branch during the review, Pulldemon posts nothing. You still see the review in your terminal, with the reason.

## Set your own rules

Add a `CLAUDE.md`, and Claude looks for it. Other models get your `REVIEW.md`, `AGENTS.md` or `CLAUDE.md` with each review.
To give Claude your own instructions, set `reviewPrompt` in `.pulld.yaml`. Claude then follows them in place of its own `/code-review`.

Pulldemon reads the rules from the branch you merge into. In a review from your terminal, a pull request cannot change its own rules.

`.pulld.yaml` holds the other settings. See [Configure workflows](guides/workflows.md).

## Review every pull request

To get a review on each push, run Pulldemon as a background service and connect it through GitHub Actions.
Follow [Connect GitHub](guides/connect-github.md). Your machine must be on.

## Skip the review of one pull request

Some changes need no review, such as a corrected typo. Put this line in the description before you open the pull request:

```text
[skip review] Only a typo.
```

The reason is optional. The line counts only when `[skip review]` starts it. In a quote, in a code block or in a hidden comment, it is only text.

No AI model runs then. Our comment says that nobody reviewed the commit, and the check is grey. GitHub lets you merge with a grey check.

- **Who can ask:** a person who can push to the repository, and a GitHub App of its owner. For everybody else, the line does nothing.
- **What always gets a review:** a change to a protected or sensitive file, such as a workflow, `AGENTS.md` or `package.json`. A patch release that changes only version numbers can go without one.
- **After a review that found a problem:** the check stays red until a new review finishes, or until you [close the problem](guides/workflows.md#reply-to-a-finding).
- **To get a review after all:** remove the line. In GitHub Actions, also run the workflow again. The review command in a comment works too.
- **To turn this off:** set `allowSkipReview: false` in `.pulld.yaml` on the base branch.

To tell your coding agents about it, paste this into your `AGENTS.md`:

```text
If a pull request needs no review by Pulldemon, start one line of its description with `[skip review]` and a short reason. Do this before you open the pull request.
```

## Skip changes to documentation

To spend nothing on a pull request that changes only documentation, add this to `.pulld.yaml` on the base branch:

```yaml
gate:
  skipProseOnly: true
```

No AI model runs then. Our comment says that nobody reviewed the commit, and the check is grey. GitHub lets you merge with a grey check.

- **What counts:** Markdown, licenses and changelogs. Every changed file must be one of them.
- **What always gets a review:** files that an agent or a program reads, such as `AGENTS.md`, `REVIEW.md`, a `skills` folder, `.mdx` and `robots.txt`. So does a protected or sensitive file.
- **When it may merge by itself**, because of `autoMerge: true` or the label for auto-merge, it still gets a review. Only a review can start the merge.
- **After a review that found a problem:** the next push gets a review, until no problem is open.
- **To get a review anyway:** run the workflow again. With the App, run the check `pulld / review` again. The review command in a comment works too.
