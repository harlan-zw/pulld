# Check a review against known defects

Run these commands from a Pulldemon source checkout with dependencies installed.
Use Node.js 24 or later.

## Compare review input without a provider

```sh
node scripts/compare-review-cost.ts origin/main HEAD
```

The command runs the current benchmark against both committed source trees. It writes `.build/review-cost.json`.
Both runs use the installed dependencies and the same 200-line TypeScript change.

| Scenario | What counts as input |
| --- | --- |
| GitHub | The primary job prompts and one read each of the generated patch and context |
| Local CLI | Both passes, including prompts and one read of each file per pass |
| Local HTTP | The message contents sent to the simulated endpoint across both passes |

For code PRs to `main`, Check compares the merge commit with its first parent.
After a successful run, one GitHub comment tracks the estimated input change. Expand unchanged results to see the numbers.
Each row models 100 repetitions at an illustrative $3 per million input tokens.
The benchmark uses `o200k_base`. It excludes cache discounts, output, tool formatting and later exploration.
The rows describe separate scenarios. Do not add them together or use them to predict a bill.

## Find regression checks before opening a pull request

```sh
node scripts/review-history.ts src/fleet.ts src/publisher/review.ts
```

Pass changed paths relative to the repository root. The command matches the three cases below.
Each match gives a past failure, the fix commit and a test file.
Run the relevant file with `pnpm exec vitest run test/fleet-evidence.test.ts`, for example.
An empty list means no recorded match. This lookup uses no agent provider.

## Replay three Pulldemon regressions

Set `MODEL` to a model supported by your provider.

```sh
node scripts/review-benchmark.ts --suite history --driver opencode --model "$MODEL"
```

This runs six local reviews. Normal provider charges apply.
Each checkout contains the contract and one staged file. The reviewer receives no labels or paired implementation.
Each pair shares rules and the local review budget. Pulldemon rejects changes to the reported provider or model.

| Reduced case | Regression |
| --- | --- |
| [Score](https://github.com/harlan-zw/pulld/pull/186) | An earlier score leaked into an unscored review. |
| [Threads](https://github.com/harlan-zw/pulld/pull/179) | A reworded finding closed its active thread. |
| [Queue](https://github.com/harlan-zw/pulld/pull/186) | An incomplete scan reported a clear queue. |

A catch requires exactly one finding with the changed line, concrete input, actual result and expected result.
The totals count missed cases, false blockers on repairs and other noise on repairs separately.
Inspect `unverified` findings for wording differences. They count as misses.
Any miss, false blocker, noise or provider failure makes the command exit nonzero.

## Compare Codex review effort

Choose a configured Codex model that supports both effort levels.
Each command starts six local reviews. Normal provider charges apply.

```sh
node scripts/review-benchmark.ts --suite history --driver codex --model "$MODEL" --tier standard > standard.json
node scripts/review-benchmark.ts --suite history --driver codex --model "$MODEL" --tier fast > fast.json
```

The benchmark requests low effort for `fast`, medium for `standard` and high for `flagship`.
The model stays fixed. These settings apply only to the benchmark.

Compare missed defects and false blockers first. Then compare `trial.attempts` for the same cases.
It counts provider starts, retries and reported tokens. If `missingUsage` exceeds zero, token totals are incomplete.
Each tier review also writes its counts to standard error. These records survive a later provider failure.
The `usage` field shows the local review report or `null` when unavailable. Do not add it to the attempt totals.

Compare the two saved history reports offline. This command starts no reviews.

```sh
node scripts/compare-review-effort.ts standard.json fast.json
```

Use the same clean checkout and model for both runs. Each report records the Git revision before the first review.
The comparison pairs cases by file and fix commit. It rejects missing fixtures and mixed revisions, models or tiers.
A `blocking` catch blocked or dismissed the broken change. An `advisory` catch found the defect without blocking it.
Check both repairs and defects. A tier can catch every defect and still lose a blocking verdict.
The comparison sums only `trial.attempts`. If any usage report is missing, it returns `usage: null` for both tiers.
Cached input is part of input. Token totals cannot establish cost or subscription savings.

Repeat the comparison before drawing conclusions. Three examples cannot establish a safe default for all reviews.

## Check the delivery threshold

```sh
node scripts/review-benchmark.ts --driver opencode
```

Choose your configured provider with `--driver`. Add `--model` to request a specific model.
This sends two small, synthetic changes to your provider. Normal provider charges apply.
Pulldemon uses local review in temporary Git repositories. It posts nothing to GitHub.

Both changes implement the [shipping example](https://github.com/harlan-zw/pulld-pilot/pull/1).
Delivery costs 600 cents below 5000 cents and becomes free at 5000 cents.
One change uses `>=`. The other uses `>`, which charges 600 cents at exactly 5000 cents.

| Case | Passing result | What to check |
| --- | --- | --- |
| Clean | `quiet` | Any finding or rejection counts as `noise`. Local reviews can require human review because CI is missing. |
| Broken | `caught` | One finding must cite the return line and prove the incorrect fee. |

Pulldemon asks both reviewers for the same proof format.
The broken case requires `deliveryFee(5000) returns 600, expected 0` on line 6 of `delivery.ts`.
No finding counts as `missed`. Inspect `unverified` findings for alternate wording, wrong locations or extra claims.
The command exits with a nonzero code on any failed case or provider failure.

This pair checks a single boundary. Repeat it to check consistency.
Use `pulld eval run` separately to replay repository policy without calling an agent provider.
