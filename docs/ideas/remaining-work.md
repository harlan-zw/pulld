# Remaining work

Written on 24 December 2026, after the release of 0.29.0. Updated on 25 December, after the release of 0.31.3.

Steps 1 to 5 are done. 0.31.0 is the first release with step 5.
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
| 5. A reviewer that is yours | [#377](https://github.com/harlan-zw/pulld/pull/377) | A vision that says who it is for and what we may claim. |
| | [#379](https://github.com/harlan-zw/pulld/pull/379) | Reports and stats for each pull request in `pulldemon ui`. |
| | [#383](https://github.com/harlan-zw/pulld/pull/383), [#384](https://github.com/harlan-zw/pulld/pull/384) | A reply in plain words closes a finding. A rejected small remark stays away on the next pull requests. |
| | [#380](https://github.com/harlan-zw/pulld/pull/380), [#382](https://github.com/harlan-zw/pulld/pull/382) | Setup shows how a repository merges, finds costly files, and asks. `optionalChecks` names checks that do not count. |
| | [#381](https://github.com/harlan-zw/pulld/pull/381) | `[skip review]` in the description skips the review of one pull request. |
| | [#385](https://github.com/harlan-zw/pulld/pull/385) | A third less cost on the same findings. `skipProseOnly` works. A setting that does nothing gives a warning. |
| | [#386](https://github.com/harlan-zw/pulld/pull/386), [#378](https://github.com/harlan-zw/pulld/pull/378) | Each review has exactly one ending, and a clearer first line. |
| | [#397](https://github.com/harlan-zw/pulld/pull/397), [#400](https://github.com/harlan-zw/pulld/pull/400), [#407](https://github.com/harlan-zw/pulld/pull/407) | Faults from the first live tests: a promise about a memory that it did not keep, and a docs change that could merge without a review. |
| | [#399](https://github.com/harlan-zw/pulld/pull/399), [#412](https://github.com/harlan-zw/pulld/pull/412) | When everything is paused or the plan ran out, a pull request says so after 30 seconds. |
| | [#415](https://github.com/harlan-zw/pulld/pull/415), [#416](https://github.com/harlan-zw/pulld/pull/416) | A green comment shows a smaller problem in the open, and our auto-merge waits for a person when there is one. |

## Before `v0` moves again

1. Run 20 replays of real pull requests through the new commit. Use today's `v0` and the new commit, each with the daemon that people run now and with the new daemon.
2. Run one real review in another repository.
3. Update your own daemon first.
4. Test each new promise on a throwaway branch, with a reviewer in a pool of its own. Test the box or the reply, and also the next pull request after it.
5. Write down the command that moves the tag back. Then move it.

The newest part, "A reviewer that is yours", was tested like that on 25 December: replies, threads that open again, "Fixed in", `[skip review]`, `optionalChecks` and a run without a free machine. The box "Leave out remarks like this in this repository" got its test after the release, and it failed. The unit tests were green, because their reviewer always agrees. So a new instruction to the reviewer needs a try with a real one, several times.

Not measured yet: what the shorter cache does to the plan limit in one day of reviews.

Move `v0` before a release of the CLI. An older Action ignores `optionalChecks` and `allowSkipReview` without a word.

## Parked, by value

Build these only when people ask for them. The pull requests stay open.

| Pull requests | Impact /100 | Effort | What a person gets |
| --- | ---: | :---: | --- |
| `pulldemon watch`: [#260](https://github.com/harlan-zw/pulld/pull/260), [#261](https://github.com/harlan-zw/pulld/pull/261), [#262](https://github.com/harlan-zw/pulld/pull/262), [#263](https://github.com/harlan-zw/pulld/pull/263), [#264](https://github.com/harlan-zw/pulld/pull/264), [#286](https://github.com/harlan-zw/pulld/pull/286), [#313](https://github.com/harlan-zw/pulld/pull/313) | 85 | L | Your changes get a review by themselves. No relay is needed. |
| Background reviews on your own login: [#323](https://github.com/harlan-zw/pulld/pull/323), [#326](https://github.com/harlan-zw/pulld/pull/326), [#329](https://github.com/harlan-zw/pulld/pull/329), [#332](https://github.com/harlan-zw/pulld/pull/332), [#355](https://github.com/harlan-zw/pulld/pull/355), [#341](https://github.com/harlan-zw/pulld/pull/341) | 70 | L | The service reviews with your Claude plan. Each job has its own home folder. |
| [#305](https://github.com/harlan-zw/pulld/pull/305) | 55 | M | A review stays after a rebase that changes nothing. |
| [#298](https://github.com/harlan-zw/pulld/pull/298) | 45 | M | A small push gets a review of the new lines only. |
| [#282](https://github.com/harlan-zw/pulld/pull/282) | 25 | M | A shorter prompt for agents other than Claude. Our test showed no gain. |

## Next ideas

| Idea | Impact /100 | Effort | What a person gets |
| --- | ---: | :---: | --- |
| One pass for bugs and security | 65 | M | The separate security pass read 96% of the same files again, and found one new minor problem in 56 runs. Compare both for a week first. |
| Let the other model do the second pass, as an option | 60 | M | Claude and Codex together found 74 of 104 known bugs, against 63 for one of them. It costs about twice as much. |
| Offer a line for `REVIEW.md` after three replies of the same kind | 45 | S | A memory becomes a rule for everybody. It needs real replies first. |
| Say why auto-merge stays off, always | 35 | S | The comment says it only when the reviewer asked for auto-merge. It is told not to ask while a finding is open, so most people never see the reason. |
| Count skipped reviews and closed findings in the stats | 40 | S | The stats show both as "not reviewed" or not at all. |
| "Needs an approval by a member" as a setting | 35 | M | Two of six studied repositories work like that. |

Tested, and not worth building:

- **Risky folders from history.** In 1,145 merged pull requests, folders that needed fixes before were hardly better than random folders.
- **No review for version bumps.** It would have lost a real blocking problem.
- **More ways to look for bugs in Claude's prompt.** "Find the bugs first" went from 52 to 63 of 104 known bugs. A second look at the parts without a finding gave 68, and one pass for each question gave 66. Neither reached the 10% that we had asked for before the test.
- **Claude Code's own `/code-review` in the service.** It found 71 of 104, but it called every problem high, so it blocked 24 of 24 pull requests. It also had 0.62 weak remarks for each review, against 0.04.
- **"Find the bugs first" for Codex.** It found 72 instead of 63 of 104, but weak remarks went from 0.54 to 2 for each review, and it used three times the tokens.
- **The smallest model for small changes.** Both of its findings were wrong. In a test with 18 planted bugs, twice each, it missed 2 of 36, and once asked to merge the bug. The standard model missed none and was as fast.

Rules that stay:

- Only a person who can push teaches Pulldemon something. Text by strangers never does.
- A reply can stop a finding from blocking. It never makes a pull request ready.
- A memory never changes a result. It only folds small remarks away.
- History and habits only ask. They never lower a protection without a yes.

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
- While something blocks, a remark that you turned off shows again, with the same box below it.
- "2 more" and "2 optional notes" can have more lines below them, because the fixed notes stand in the same list.
- A repository without checks gets a yellow line on every change. That can teach people to ignore yellow.
- "Please check that you want this change." is a question with a red mark.
- A pull request that you merge seconds after "ready" can get a red review job without words.
- A local review can say `ci=missing` although the checks are green.
- `review --pr` needs about 10 seconds to read GitHub, because it asks one question after the other.
- Auto-merge that a person turned on stays on when a review finds a blocker, or when a later push touches a sensitive file. Ours is turned off.
- After a plan limit without a GitHub App, the job is green although nobody reviewed. Only the comment says it.
- "We could not tell if this is fixed" about a problem from a comment of 0.28.1 or older shows the title twice, and the proposed fix is gone.

- An answer in plain prose, without our format, still ends as "Not reviewed".
- The App posts no comment when nobody reviewed. Its check can show raw text such as `[pulld:deferred:paused]`.
- `src/local-review.ts` still has its own flags for the ending of a review.
- With the shared login `github-actions[bot]`, another workflow could write a decision in our name. An own App avoids this.
- A pull request with more than 100 threads can keep a thread open after a reply closed the finding.

**Settings and setup**

- `onboard --force` replaces the whole `.pulld.yaml`, with every setting in it.
- The built-in list of sensitive files minds upper and lower case, and misses folders such as `basic-auth/` and `db/migrate/`. A change there changes reviews for everybody.
- `requireTestChange: false` alone never lets code without a test merge, because the confidence stays too low.
- The links from a later fix to an earlier pull request miss words such as "Follow-up to". Text by a stranger can also create such a link.

**Issues**

- An issue from a person outside the repository starts nothing until a maintainer adds `pulld:triage`. Only the log says so.
- The workflow must let that label through. In 14 of the 21 workflows that we looked at, it does nothing.

**Background service**

- `pulldemon ui` as a service starts outside a repository, so its report page stays empty. Add `--repo owner/name` to its command.
- A computer that shuts down during a job loses that job.
- On a Mac, `service install` does not check that the service stays up.
- A restart of the example unit in the sandbox guide ends a running job.
- `service uninstall` with a service file from before 0.29.1 ends a repair without a word.

## Tests that can fail by chance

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
