# Check a review against a known delivery fee

Run this from a Pulld source checkout with dependencies installed and an agent provider configured.
Use Node.js 24 or later.

```sh
node scripts/review-benchmark.ts --driver opencode
```

Choose your configured provider with `--driver`. Add `--model` to request a specific model.
This sends two small, synthetic changes to your provider. Normal provider charges apply.
Pulld uses local review in temporary Git repositories. It posts nothing to GitHub.

Both changes implement the [shipping example](https://github.com/harlan-zw/pulld-pilot/pull/1).
Delivery costs 600 cents below 5000 cents and becomes free at 5000 cents.
One change uses `>=`. The other uses `>`, which charges 600 cents at exactly 5000 cents.

| Case | Passing result | What to check |
| --- | --- | --- |
| Clean | `quiet` | Any finding or rejection counts as `noise`. Local reviews can require human review because CI is missing. |
| Broken | `caught` | One finding must cite the return line and prove the incorrect fee. |

Pulld asks both reviewers for the same proof format.
The broken case requires `deliveryFee(5000) returns 600, expected 0` on line 6 of `delivery.ts`.
No finding counts as `missed`. Inspect `unverified` findings for alternate wording, wrong locations or extra claims.
The command exits with a nonzero code on any failed case or provider failure.

This pair checks a single boundary. Repeat it to check consistency.
Use `pulld eval run` separately to replay repository policy without calling an agent provider.
