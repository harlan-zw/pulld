# Remaining work

Written on 24 December 2026, after the release of 0.29.0. Updated after the release of 0.30.2.

Steps 1 to 4 are done: 0.29.1, the website, the clear comments of 0.30.0, and `v0`.
Work from the top. Add a new idea to this page, and build it later.
GitHub shows the state of each pull request.

## Done

| Done | Pull requests | Result for a person |
| --- | --- | --- |
| 1. Release 0.29.1 | [#353](https://github.com/harlan-zw/pulld/pull/353), [#354](https://github.com/harlan-zw/pulld/pull/354), [#324](https://github.com/harlan-zw/pulld/pull/324), [#334](https://github.com/harlan-zw/pulld/pull/334), [#338](https://github.com/harlan-zw/pulld/pull/338), [#343](https://github.com/harlan-zw/pulld/pull/343) | The background service keeps running after a restart and an update. |
| | [#356](https://github.com/harlan-zw/pulld/pull/356), [#357](https://github.com/harlan-zw/pulld/pull/357), [#340](https://github.com/harlan-zw/pulld/pull/340), [#358](https://github.com/harlan-zw/pulld/pull/358), [#243](https://github.com/harlan-zw/pulld/pull/243) | A partial review says why. Logins are safer. The next command is clear. |
| | [#283](https://github.com/harlan-zw/pulld/pull/283), [#289](https://github.com/harlan-zw/pulld/pull/289), [#295](https://github.com/harlan-zw/pulld/pull/295), [#310](https://github.com/harlan-zw/pulld/pull/310), [#322](https://github.com/harlan-zw/pulld/pull/322), [#339](https://github.com/harlan-zw/pulld/pull/339), [#342](https://github.com/harlan-zw/pulld/pull/342), [#344](https://github.com/harlan-zw/pulld/pull/344) | Small fixes. Close one if a later change replaced it. |
| | [#327](https://github.com/harlan-zw/pulld/pull/327), [#315](https://github.com/harlan-zw/pulld/pull/315) | The daemon starts again by itself after a plan limit. A daily test finds a new agent program that breaks a rule. |
| 2. Website | [#239](https://github.com/harlan-zw/pulld/pull/239), [#234](https://github.com/harlan-zw/pulld/pull/234), [#245](https://github.com/harlan-zw/pulld/pull/245), [#251](https://github.com/harlan-zw/pulld/pull/251), [#352](https://github.com/harlan-zw/pulld/pull/352) | A new first page, support, security, a comparison and a guide for Claude reviews. |
| 3. Clear comments | [#250](https://github.com/harlan-zw/pulld/pull/250), [#257](https://github.com/harlan-zw/pulld/pull/257), [#276](https://github.com/harlan-zw/pulld/pull/276), [#277](https://github.com/harlan-zw/pulld/pull/277), [#280](https://github.com/harlan-zw/pulld/pull/280), [#290](https://github.com/harlan-zw/pulld/pull/290), [#293](https://github.com/harlan-zw/pulld/pull/293), [#303](https://github.com/harlan-zw/pulld/pull/303), [#321](https://github.com/harlan-zw/pulld/pull/321) | One comment in plain words. "Fixed" appears only after a check on the new commit. |
| 4. `v0` moves to 0.30.1, then to 0.30.2 | [#368](https://github.com/harlan-zw/pulld/pull/368), [#369](https://github.com/harlan-zw/pulld/pull/369), [#371](https://github.com/harlan-zw/pulld/pull/371), [#328](https://github.com/harlan-zw/pulld/pull/328), [#372](https://github.com/harlan-zw/pulld/pull/372) | A fixed pull request stays green, also with an older daemon. A review reads what your own App writes, and a job that can write or merge gets no words from outside. |

## Before `v0` moves again

1. Run 20 replays of real pull requests through the new commit. Use today's `v0` and the new commit, each with the daemon that people run now and with the new daemon.
2. Run one real review in another repository.
3. Update your own daemon first.
4. Write down the command that moves the tag back. Then move it.

## Parked, by value

Build these only when people ask for them. The pull requests stay open.

| Pull requests | Impact /100 | Effort | What a person gets |
| --- | ---: | :---: | --- |
| `pulldemon watch`: [#260](https://github.com/harlan-zw/pulld/pull/260), [#261](https://github.com/harlan-zw/pulld/pull/261), [#262](https://github.com/harlan-zw/pulld/pull/262), [#263](https://github.com/harlan-zw/pulld/pull/263), [#264](https://github.com/harlan-zw/pulld/pull/264), [#286](https://github.com/harlan-zw/pulld/pull/286), [#313](https://github.com/harlan-zw/pulld/pull/313) | 85 | L | Your changes get a review by themselves. No relay is needed. |
| Background reviews on your own login: [#323](https://github.com/harlan-zw/pulld/pull/323), [#326](https://github.com/harlan-zw/pulld/pull/326), [#329](https://github.com/harlan-zw/pulld/pull/329), [#332](https://github.com/harlan-zw/pulld/pull/332), [#355](https://github.com/harlan-zw/pulld/pull/355), [#341](https://github.com/harlan-zw/pulld/pull/341) | 70 | L | The service reviews with your Claude plan. Each job has its own home folder. |
| [#305](https://github.com/harlan-zw/pulld/pull/305) | 55 | M | A review stays after a rebase that changes nothing. |
| [#298](https://github.com/harlan-zw/pulld/pull/298) | 45 | M | A small push gets a review of the new lines only. |
| [#282](https://github.com/harlan-zw/pulld/pull/282) | 25 | M | A shorter prompt for agents other than Claude. Our test showed no gain. |

## Ideas, not built

These have no pull request. Ask people who try Pulldemon before you build one.

| Idea | Impact /100 | Effort | What a person gets | Start with |
| --- | ---: | :---: | --- | --- |
| A full report for each pull request in `pulldemon ui` | 75 | M | One page with the answer, every problem and its history, what was read, and the checks. Today the page shows jobs and no results. | Read the hidden result in our own comment. It needs no database and no account with us. |
| Learn from what you reject | 70 | M | Pulldemon proposes a rule, and you accept it into your repository. Today a dismissed problem counts only on that pull request. | Ask for a reason with each dismissal. Then propose one line for `REVIEW.md`. |

Rules for learning:

- Only a person who can push teaches a rule. Text by strangers never does.
- A rule can never hide a serious problem or a security problem.
- Pulldemon reads rules from the base branch only, as it does today.
- The report shows which rule changed a result.

## Before `pulldemon watch` can ship

- Include the service fixes of step 1. Without them, the service keeps the old version after an update with pnpm.
- Run one real Claude review through it.
- Fix `--install` for a person who signed in to GitHub in the terminal only. It can say "now watches" while the service cannot reach GitHub.
- Read the terms of Anthropic once more. Watch uses a personal login while nobody is at the keyboard.
- Test a Mac that really sleeps.

## Before reviews of only the new lines can ship

- Tell the reviewer that it gets a part of the change. Today it reads that it gets the whole change.
- Measure if these reviews miss problems.

## Known gaps without a pull request

**Logins**

- A stop in the second when Codex renews a ChatGPT login can sign you out of Codex.
- A Claude login that becomes old in the middle of a review can get lost if you stop the review then.
- Two reviews at the same time on a slow network can say that Claude did not accept your login. Try again.
- On a Mac, Codex and Antigravity cannot review. The service cannot use a Claude login there.

**Reviews**

- A review on GitHub has no proof that the reviewer read all of a large change. So it is never Ready over 120,000 characters.
- With Codex, a large change is always a partial review.
- A review that starts some seconds after a push can fail, because GitHub still names the old commit. Run it again.
- With GitHub Actions, "Checks are still running" stays in the comment when the checks end later.
- The same note can appear twice, once from the review and once from the security check.
- "2 optional notes" can have more lines below it, because the fixed notes stand in the same list.
- A repository without checks gets a yellow line on every change. That can teach people to ignore yellow.
- "Please check that you want this change." is a question with a red mark.
- A pull request that you merge seconds after "ready" can get a red review job without words.
- A local review can say `ci=missing` although the checks are green.
- `review --pr` needs about 10 seconds to read GitHub, because it asks one question after the other.
- When GitHub's auto-merge is already on and a review finds a blocker, auto-merge stays on. Only a large change turns it off.
- After a plan limit without a GitHub App, the job is green although nobody reviewed. Only the comment says it.
- "We could not tell if this is fixed" about a problem from a comment of 0.28.1 or older shows the title twice, and the proposed fix is gone.

**Issues**

- An issue from a person outside the repository starts nothing until a maintainer adds `pulld:triage`. Only the log says so.
- The workflow must let that label through. In 14 of the 21 workflows that we looked at, it does nothing.

**Background service**

- A computer that shuts down during a job loses that job.
- On a Mac, `service install` does not check that the service stays up.
- A restart of the example unit in the sandbox guide ends a running job.
- `service uninstall` with a service file from before 0.29.1 ends a repair without a word.

## Tests that can fail by chance

- `test/earlier-check.test.ts` forbids the text `161` in a comment. A commit number can hold it.
- `test/machine-folders.test.ts` needs up to 9 of its 15 seconds on a hosted Mac, and more on a slow one.
- `test/daemon-start.test.ts` looks through all programs of the machine for a fixed, made-up token.

## Not tested yet

- The renewal of a real, old Claude or ChatGPT login.
- A real Claude login on a person's own Mac.
- The service on Linux systems other than Ubuntu.
- The Docker command in the sandbox guide.
- An update of Node.js from Homebrew under a running service.
- A real security check on a large change.

## Regular upkeep

- Read the prices and facts of the comparison page again each month, and before you link to it.
- Read the guide for Claude reviews again when Anthropic releases a new version of its action.
- Test each new version of Claude Code and Codex before you rely on it.
