# Pulldemon for Claude Code

Ask one question before you merge: **what is left?**

```text
/pulldemon:left 123
```

Reviewers leave comments. Someone replies "fixed". Then you have to find out if it is true.
This command reads every problem that anyone raised on a GitHub pull request, from people and bots.
It checks each one against the code at the newest commit, then tells you which are still there.

Here is a real answer, shortened and with today's headings, for [unjs/unhead#1146](https://github.com/unjs/unhead/pull/1146) at an earlier commit.
Someone had marked the second problem as fixed.

> **4 still there, 1 fixed**
>
> **Still there**
>
> 1. `patchBoundary.ts:2` A comment closed by `--!>` or `<!-->` is never seen as closed. Line 50 only clears on `-->`, so all later patches and body tags can be dropped.
> 2. `server.ts:556` A patch can still land inside an SVG `title` attribute value. Quotes are escaped, but with a nonce, `nonce="…"` (line 134) ends the app's value and breaks its markup.
>
> **Fixed**
>
> - `patchBoundary.ts:23` A large split script stopped all later updates. The cap was removed, and an 11-character tail now finds `</script>`.

## Install

In Claude Code 2.1.275 or newer:

```text
/plugin install pulldemon --marketplace harlan-zw/pulld
```

If it asks, press `y` to add the marketplace, then choose **Install for you**.

On an older version, or in your shell:

```sh
claude plugin marketplace add harlan-zw/pulld
claude plugin install pulldemon@pulldemon
```

You need:

- [GitHub CLI](https://cli.github.com), signed in with `gh auth login`
- Node.js 20 or newer
- Git

## Use

| Type this | To check |
| --- | --- |
| `/pulldemon:left` | the pull request of your current branch |
| `/pulldemon:left 123` | pull request 123 of this repository |
| `/pulldemon:left https://github.com/owner/repo/pull/123` | any pull request you can read |

Each problem gets one of three answers:

- **Still there.** It can still happen at the newest commit.
- **Cannot tell.** The code alone does not settle it, for example because it needs a run.
- **Fixed.** The code changed, and the answer names the line that stops it.

A resolved thread or a reply that says "fixed" never counts as proof.

## What it does with your code

- It only reads. It posts nothing, changes no files and never runs your project.
- It uses your own GitHub login and your own Claude Code. It uses no Pulldemon server, account or key.
- We collect no data.
- It reads the newest commit on GitHub, not the files on your disk. If the branch of the pull request has commits or edits that you did not push, it says so. It does not see new files that you never added to Git.
- If your checkout does not have that commit, it keeps a copy in your temporary folder.

## How far to trust it

It is a careful reader, not a test run. It can be wrong.
Read the line it names before you merge something that matters.

We test it on [52 real problems with known answers](https://github.com/harlan-zw/pulld/blob/main/test/fixtures/left/cases.json).
In 16 of them the problem was still there, and it called none of those fixed.
In 34 the problem was fixed, and it missed 2 of those.
That is a small set. Earlier rules got one wrong, and we made them stricter for that case.

## Update or remove

```sh
# update: get the new list first, then the plugin
claude plugin marketplace update pulldemon
claude plugin update pulldemon@pulldemon

# remove
claude plugin uninstall pulldemon@pulldemon
```

Something wrong? [Open an issue](https://github.com/harlan-zw/pulld/issues) with the pull request link.
Pulldemon also [reviews pull requests](https://github.com/harlan-zw/pulld#readme).

[MIT](./LICENSE)
