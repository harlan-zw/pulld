# Security policy

## Report a problem

Report a security problem in private. [Open a private report on GitHub](https://github.com/harlan-zw/pulld/security/advisories/new).
Do not open a public issue, pull request or discussion for it.

Include:

- The version, commit or `v0` reference that you use.
- What an attacker needs, and what they gain.
- The smallest steps that show the problem.

Remove real tokens, keys and private code from your report.
We aim to reply within three working days.

## Supported versions

Security fixes go to the latest `pulldemon` release on npm and to the `v0` tag for GitHub Actions.
Older releases get no fixes.

## Reports that help most

- A sandboxed review reads or writes a file outside its workspace.
- A provider login, API key or GitHub token reaches the relay, a log or a comment.
- A pull request changes its own review rules, or gets a Ready result without a finished review.
- The relay gives one person access to another person's jobs.
