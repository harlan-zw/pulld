# Check a review against known defects

Run this from a Pulldemon source checkout with dependencies installed and an agent provider configured.
Use Node.js 24 or later.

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

A catch requires the changed line and the concrete input, actual result and expected result.
The totals count missed cases, false blockers on repairs and other noise on repairs separately.
Inspect `unverified` findings for wording differences. They count as misses.
Any miss, false blocker, noise or provider failure makes the command exit nonzero.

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
