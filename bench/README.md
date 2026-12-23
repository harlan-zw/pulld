# Review bench

Runs one saved pull request through several reviewers and shows what each one printed.
It is not in the npm package.

## Run it

You need Linux, Bubblewrap, Node.js 24, and Claude Code with a login or `ANTHROPIC_API_KEY`.

```sh
node bench/run.ts --pr 0
```

It runs five reviewers, one at a time, with the same model, effort and checkout:

| Name | Reviewer |
| --- | --- |
| `published` | The last Pulldemon release that we compare against |
| `checkout` | Pulldemon from this folder |
| `checkout-prompt` | The same, with the prompt that providers without a review of their own get |
| `code-review` | Claude Code's `/code-review` |
| `plain` | One plain sentence that asks for bugs |

One case costs about 30 cents at list price. It uses your own plan or key.
The bench stops before `--max-starts` agent starts, and at the first plan limit notice.
Raw output stays in `.data/bench/runs`. A saved run is not started again.

## What each reviewer sees

- An empty home folder. Your own rules, settings and tools stay out.
- A read-only checkout with two commits, `main` and `feature`. It holds no pull request title, text or later commit.
- Your login as one read-only file. The bench refuses to start when the login ends within 40 minutes.

## Judge it

A person decides which findings are right. The tool only counts.

```sh
node bench/score.ts --blind
node bench/score.ts --labels labels.txt
```

The first command mixes all findings under random ids. The second counts your labels.

## What it cannot show

Ten pull requests with one run each cannot rank reviewers. Do not quote a result as a claim.
Never change a prompt because of a case that you then use to score it.

## Where the cases come from

The pull requests come from [ReviewBench](https://github.com/review-bench/ReviewBench) (MIT, see [LICENSE-ReviewBench](LICENSE-ReviewBench)).
We checked the known bugs in the code and wrote them in our own words. We added 5.a ourselves.
The code belongs to its authors. The bench downloads it, and we do not store it here.
