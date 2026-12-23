# Claude Code plugin

Ask what is left before you merge. The plugin checks every review comment on a pull request against its newest commit.

```text
/pulldemon:left 123
```

It reads the comments from people and from any review bot. A reply that says "fixed" does not count as proof.
It works by itself. You do not need the rest of Pulldemon.

## Install it

You need [Claude Code](https://claude.com/claude-code), Git, Node.js 20 or later, and the [GitHub CLI](https://cli.github.com), signed in with `gh auth login`.

```bash
claude plugin marketplace add harlan-zw/pulld
claude plugin install pulldemon@pulldemon
```

Then start a new Claude Code session. In Claude Code 2.1.275 or later, you can also type `/plugin install pulldemon --marketplace harlan-zw/pulld`.

## Use it

| Type this | To check |
| --- | --- |
| `/pulldemon:left` | The pull request of your current branch |
| `/pulldemon:left 123` | Pull request 123 of this repository |
| `/pulldemon:left https://github.com/owner/repo/pull/123` | Any pull request that you can read |

## Read the answer

Each problem gets one of three answers.

| Answer | Meaning |
| --- | --- |
| **Still there** | It can still happen at the newest commit |
| **Cannot tell** | The code alone does not settle it |
| **Gone** | The code changed, and the answer names the line that stops the problem |

This is a real answer, shortened to two of the four problems, for [an earlier commit of unjs/unhead #1146](https://github.com/unjs/unhead/pull/1146). Someone had marked the second problem as fixed.

> **4 still there, 1 gone**
>
> **Still there**
>
> 1. `patchBoundary.ts:2` A comment closed by `--!>` or `<!-->` is never seen as closed. Line 50 only clears on `-->`, so all later patches and body tags can be dropped.
> 2. `server.ts:556` A patch can still land inside an SVG `title` attribute value. Quotes are escaped, but with a nonce, `nonce="…"` (line 134) ends the app's value and breaks its markup.
>
> **Gone**
>
> - `patchBoundary.ts:23` A large split script stopped all later updates. The cap was removed, and an 11-character tail now finds `</script>`.

## How far to trust it

It is a careful reader, not a test run. It can be wrong. Read the line that it names before you merge something that matters.

We test it on [52 real problems with known answers](../test/fixtures/left/cases.json).

- In 16 of them the problem was still there. It called none of those gone.
- In 34 the problem was fixed. It missed 2 of those.

That is a small set. Earlier rules got one wrong, and we made them stricter for that case.

## What it does with your code

- It only reads. It posts nothing, changes no files and never runs your project.
- Claude Code sends the comments and the code that it reads to Anthropic, under your own account. It counts toward your Claude limits.
- GitHub gets only read requests, with your own GitHub login.
- It sends us nothing.
- It checks the newest commit on GitHub. It does not check edits that you did not push.
- If your checkout does not have the newest commit, it keeps a copy in your temporary folder.

## Update or remove it

```bash
claude plugin marketplace update pulldemon
claude plugin update pulldemon@pulldemon
```

To remove the plugin and the copy that Claude Code keeps, run these two commands.

```bash
claude plugin uninstall pulldemon@pulldemon
claude plugin marketplace remove pulldemon
```
