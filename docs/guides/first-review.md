# This guide moved

It is now two pages. This page stays so that older links still work.

## Review a local change

Read [Run your first review](../first-review.md).

Without `--post`, nothing goes to GitHub. To put the review on the pull request, add `--post`.

```bash
npx pulldemon review --pr 123 --post
```

The comment comes from the account that the GitHub CLI is signed in to.
Pulldemon keeps one comment on each pull request. It edits that comment on the next review and leaves every other comment alone.
If the pull request closes, changes its base branch or gets a newer commit during the review, Pulldemon prints the review and doesn't post it.

## Connect GitHub

Read [Connect GitHub](connect-github.md).
