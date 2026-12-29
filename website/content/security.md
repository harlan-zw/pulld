# Security

What a Pulldemon review can and cannot do on your machine.

## We test each of these lines

Every line below has an automated test with the same words. If a line stops being true, the test fails.

- A review posts nothing to GitHub until you add --post.
- A review does not post if someone pushes while it runs.
- An incomplete review never says Ready.
- A pull request cannot change the rules for its own review.
- Files that usually hold secrets, such as .env and private keys, never reach the model.
- Claude can read, search and list files. It gets no shell, no editing and no web access.
- Your Claude or ChatGPT login reviews only your own changes, and never a fork.
- If the guard that hides your login fails its check, Claude does not start.
- If a test command in the Codex sandbox can see your login or use your network, Codex does not start.
- Only your machine can open the files that GitHub Actions encrypts for it.

[Read the tests](https://github.com/harlan-zw/pulld/blob/main/test/security-statement.test.ts).

These lines are about a review from your terminal. The last line is about [Connect GitHub](https://github.com/harlan-zw/pulld/blob/main/docs/guides/connect-github.md).

## What can still go wrong

- A hostile pull request can mislead any AI reviewer. Do not merge only because a review found no problem.
- Claude Code and Codex must hold your login to work. A flaw in those programs could still expose it.
- Codex reads files with commands. They run in the sandbox that Codex makes, and not in ours. Read [how we check it](https://github.com/harlan-zw/pulld/blob/main/COMPLIANCE.md#your-own-chatgpt-login-in-a-local-review).
- Pulldemon cannot spot every secret in ordinary code. A key in a source file can reach your AI provider.
- With `--unsafe-no-sandbox`, a review runs without the sandbox. Use it only on code that you trust.
- A change that you apply and commit yourself counts as yours, also when someone else wrote it.
- The full GitHub setup can do more. If you turn on fixes, it can run commands and push code. Read [how to sandbox the service](https://github.com/harlan-zw/pulld/blob/main/docs/guides/sandbox.md) first.

[Where your code goes](/docs/where-your-code-goes/) lists who receives what.

## Report a problem

[Report it in private on GitHub](https://github.com/harlan-zw/pulld/security/advisories/new). Do not open a public issue.
GitHub sends your report in private to the people who maintain Pulldemon.
