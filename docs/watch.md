# Watch your pull requests

Get a review on every push. Pulldemon looks for your new commits once a minute, reviews them on your machine, and keeps one comment on each pull request.

## Start it

First [run a review](first-review.md) and sign in to the [GitHub CLI](https://cli.github.com). Then name the repositories to watch.

```bash
npx pulldemon watch owner/repo owner/other-repo
```

It works on public and private repositories. You can name 20.
Next time, `npx pulldemon watch` uses the same ones.

Reviews arrive while this terminal is open. Press Ctrl+C to stop.

If Pulldemon already reviews this repository through GitHub Actions, turn that off first. Otherwise, two reviewers comment.

## Keep it on in the background

Install Pulldemon once, then turn the terminal watcher into a service.

```bash
npm install --global pulldemon
pulldemon watch owner/repo --install
```

It starts again when you log in. On Linux, it stops when you log out. To keep it on, run `loginctl enable-linger "$USER"`.
To see the plan without a change, add `--dry-run`.

The background service uses your Claude login. It cannot see a key or a model that you set in a terminal.
To use one of those, run the install command once. It names a private file, `~/.config/pulld/watch.env`, and the lines to add. Add your values, then run the command again.

To turn it off, run this.

```bash
pulldemon watch --uninstall
```

## See what it does

```bash
npx pulldemon status
```

`status` lists each pull request. It says if it was reviewed, and if not, why.

## What it reviews

| Pull request | Reviewed? |
| --- | --- |
| You opened it | Yes |
| An agent opened it, and you listed that account | Yes. See [whose pull request is it](review-a-pull-request.md#whose-pull-request-is-it) |
| Another person opened it | No |
| It comes from a fork | No |
| It is a draft | No. Mark it ready to get a review |

## What happens when

| When | Pulldemon |
| --- | --- |
| You push several times | Waits for 90 quiet seconds, then reviews the last commit |
| You push during a review | Stops that review and starts on the new commit |
| You push again after a review | Reads only the new lines when that is safe, and checks each earlier problem |
| A pull request had no push for 7 days when you first start | Leaves it alone |
| Your machine sleeps | Reviews the newest commits after it wakes |
| Your plan reaches its limit | Posts nothing, waits for the reset, then goes on |
| A review fails | Tries three times. Then `status` names the reason |
| It has done 20 reviews today | Goes on tomorrow |

We tested the sleep row by stopping Pulldemon for 7 minutes, on Linux and on a Mac. We did not test a Mac that really sleeps.

To change the daily limit, add `--daily-limit 40`. A review never blocks a merge.

## Which AI it uses

Automatic reviews use Claude, an API key or a model on this machine. OpenAI asks for a key when nobody starts the review.

Your machine must be on. For reviews at any hour, use [a machine that stays on](always-on-machine.md).
