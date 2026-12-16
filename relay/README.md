# Pulld Cloudflare Relay

Deploy a private relay on Cloudflare Workers and Durable Objects for Pulld jobs, snapshots, webhooks, and WebSocket event streams.
The Durable Object hibernates when idle, so idle connections cost zero compute duration.

Your local agent provider credentials never touch the relay.
For a personal public repository, [connect GitHub](../docs/guides/first-review.md#connect-github) through `https://relay.pulld.dev`.
For local reviews, skip relay setup entirely.

The public relay uses its [OAuth app quota](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#primary-rate-limit-for-oauth-apps) to verify public pull requests and merge commits.
Only the relay sends the app credentials to `api.github.com`. It skips redirects and custom API hosts.
The pool must have a connected daemon for the repository. Other pools use anonymous GitHub reads.
Each minute, the relay allows 72 verification reads across the app and 12 per repository owner across all pools.
Each fallback request uses another read. Once an allocation runs out, the relay uses anonymous reads for that pool.
If GitHub limits reads, rerun the workflow after the displayed time.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/harlan-zw/pulld/tree/main/relay)

## Two-Plane Relay Roles

- **Plane 1, GitHub App reviews:** Receives signed webhooks at `POST /webhooks/github` and sends read-only review jobs to your daemon. Requires a Plane 1 relay deployment and needs no workflow YAML in target repos.
- **Plane 2, GitHub Actions patches and tools:** Verifies short-lived OIDC JWTs on `POST /v1/jobs` and `PUT /v1/snapshots/:id`. Streams live events and brokers in-runner verification and isolated `tool-secrets`.

## Setup in 4 Steps

### 1. Deploy the Cloudflare Worker

Use the Deploy to Cloudflare button above, or deploy from a clone:

```bash
cd relay
pnpm install
pnpm deploy
```

Note the deployed URL, such as `https://pulld-relay.<your-subdomain>.workers.dev`.

### 2. Create Your Private GitHub App (Plane 1)

Run the manifest wizard locally to create a private, least-privilege GitHub App pointed at `<relay>/webhooks/github`.
Your deployed relay must support Plane 1 `POST /webhooks/github` (or pass `--skip-relay-check` before deploying):

```bash
pulld app create --relay https://pulld-relay.<your-subdomain>.workers.dev --wrangler-dir ./relay
```

This sets `PULLD_APP_ID`, `PULLD_APP_PRIVATE_KEY`, and `PULLD_WEBHOOK_SECRET` on your Worker and prints the install link.

### 3. Configure Daemon Token and OIDC Allowlist (Plane 2)

Create a strong random daemon token and configure your OIDC allowlist (`PULLD_OIDC_ALLOWED_REPOS` or `PULLD_OIDC_ALLOWED_OWNERS`).
GitHub Actions workflows then sign in with short-lived OIDC JWTs and zero repository secrets:

```bash
pnpm exec wrangler secret put PULLD_DAEMON_TOKEN
pnpm exec wrangler secret put PULLD_OIDC_ALLOWED_REPOS
```

- `PULLD_DAEMON_TOKEN`: Shared secret for daemon `/ws/daemon` handshakes and local CLI access.
- `PULLD_APP_ID`: Private GitHub App ID for Plane 1 webhook dispatch and Check Runs.
- `PULLD_APP_PRIVATE_KEY`: Private GitHub App PEM key for minting short-lived installation tokens.
- `PULLD_WEBHOOK_SECRET`: HMAC-SHA256 secret verifying GitHub webhook signatures on `POST /webhooks/github`.
- `PULLD_BRIDGE_SECRET`: Legacy fallback alias used when `PULLD_DAEMON_TOKEN` is unset.
- `PULLD_OIDC_ALLOWED_REPOS`: Comma-separated `owner/repo` allowlist verified against GitHub JWKS and bound to each job repository.
- `PULLD_OIDC_ALLOWED_OWNERS`: Optional comma-separated GitHub owner allowlist for GitHub Actions OIDC JWTs.
- `PULLD_OIDC_ALLOWED_WORKFLOW_REFS`: Optional comma-separated `job_workflow_ref` allowlist (exact ref or `<owner>/<repo>/.github/workflows/<file>.yml@` prefix; trailing `@` rules accept `refs/heads/`, `refs/tags/`, or a 40-char hex SHA and reject `refs/pull/`).
- `PULLD_OIDC_ALLOWED_TRUSTED_ACTORS`: Optional comma-separated GitHub logins permitted to run trusted-tier jobs (include GitHub App bot actors such as `<app-slug>[bot]` when dispatching `workflow_dispatch` via a GitHub App).
- `PULLD_OIDC_AUDIENCE`: Optional expected JWT audience (defaults to the relay origin URL).
- `PULLD_OIDC_ISSUER`: Optional OIDC issuer override (defaults to `https://token.actions.githubusercontent.com`).
- `PULLD_OIDC_JWKS_URL`: Optional OIDC JWKS URL override.

### 4. Connect `pulld start` and Verify

Start the daemon on your machine with your relay URL and `PULLD_DAEMON_TOKEN`:

```bash
pulld start --relay https://pulld-relay.<your-subdomain>.workers.dev
```

Then run `pulld doctor` or check the health endpoint directly:

```bash
pulld doctor --relay https://pulld-relay.<your-subdomain>.workers.dev
curl https://pulld-relay.<your-subdomain>.workers.dev/health
```

A connected daemon returns `{ "ok": true, "connectedWorkers": 1, "activeJobs": 0, "providers": [...] }`.
The `providers` list aggregates agent provider readiness across connected daemons, deduplicated by `kind:id` with ready entries preferred.

## Snapshot Storage

Snapshots expire automatically after 15 minutes via Durable Object alarms.
When no R2 bucket is bound, the relay stores snapshots in chunked Durable Object SQLite rows.
To offload large snapshots to R2, uncomment the `SNAPSHOTS` bucket binding in `relay/wrangler.jsonc`.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/health` | Returns connected daemon count (`connectedWorkers`), active job count, and aggregated `providers` readiness. |
| `POST` | `/webhooks/github` | Receives signed Plane 1 GitHub App webhooks (requires a Plane 1 relay deployment). |
| `GET` | `/license/checkout` | Returns the Stripe Payment Link, currency and unit amount in minor units. Unavailable checkout returns `{ "url": null }`. |
| `POST` | `/webhooks/license` | Optional Polar/Stripe billing webhook. Delivers signed keys through an HTTPS endpoint or Resend. Returns `404` when disabled. |
| `GET` | `/v1/ps` | Lists connected daemons, recent jobs, and active (`Elevated`/`Tripped`) circuit breakers. Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `POST` | `/v1/jobs` | Creates a job, clamps trust tier and outputs for OIDC callers, and dispatches it to a ready daemon. |
| `POST` | `/v1/jobs/:id/cancel` | Cancels a queued or running job and notifies subscribed clients and the assigned daemon. |
| `POST` | `/v1/circuit-breaker/reset` | Resets a tripped repository circuit breaker (`{ "repo": "owner/name" }`) and clears its prior outcome window (no-op when not tripped). Requires the dedicated `PULLD_OPERATOR_TOKEN` (daemon tokens, tenant tokens, and OIDC workflow JWTs are rejected with `403`; multi-tenant mode also requires `X-Pulld-Tenant-Owner-Id`). |
| `PUT` | `/v1/snapshots/:id` | Uploads a temporary repository snapshot (15-minute TTL). Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `GET` | `/v1/snapshots/:id` | Downloads a repository snapshot before expiry. Accepts GitHub Actions OIDC JWTs or `PULLD_DAEMON_TOKEN`. |
| `GET` | `/ws/daemon` | Accepts hibernatable WebSocket connections from `pulld start`. Authenticates via `DaemonHello` using `PULLD_DAEMON_TOKEN`. |
| `GET` | `/ws/client` | Accepts hibernatable WebSocket connections for live job events, `afterSeq` replay, and verify feedback. |

## Optional Pool Routing

Send the `X-Pulld-Pool` header or `pool` query parameter to isolate separate relay pools on one deployment.
If you omit both, requests route to the `default` pool.
Pool names allow 1 to 64 letters, digits, dots, underscores, or hyphens.

## Optional White-Label Licensing and Minting Webhook

For Plane 1 reviews, store `PULLD_LICENSE_KEY` as a Worker secret.
For GitHub Actions, use an Actions secret with the same name.
Never commit a license key.

Pulld verifies the signature offline. A valid one-time key removes the promotional link from review summaries.
The automated review disclosure stays visible.
Private deployments can set `PULLD_LICENSE_PUBLIC_KEY` to override the embedded Ed25519 verification key.

### Issue keys for one-time purchases

Before upgrading a relay that issues keys, configure the products below.
Missing product settings pause delivery. Existing keys continue to work offline.

1. Choose one billing provider per relay. Use a dedicated one-time product for each tier you sell.
2. Set `PULLD_LICENSE_PRO_PRODUCT_ID`, `PULLD_LICENSE_TEAM_PRODUCT_ID` or both. Use distinct product IDs from your provider.
3. For Stripe, store `PULLD_LICENSE_STRIPE_RESTRICTED_KEY` as a Worker secret. Grant read access to Checkout Sessions.
4. Set `PULLD_LICENSE_DELIVERY_URL` to an HTTPS endpoint. Optionally set `PULLD_LICENSE_DELIVERY_TOKEN` for Bearer authentication. Stripe Pro can use [Resend](#send-stripe-pro-keys-through-resend) instead.
5. Store the Ed25519 PKCS#8 PEM in `PULLD_LICENSE_SIGNING_KEY` and the provider secret in `PULLD_LICENSE_WEBHOOK_SECRET`.

`POST /webhooks/license` returns `404` until both signing secrets exist.
The relay verifies each signature within five minutes. It ignores subscriptions, zero totals and unrelated products.
Only the configured product ID determines the tier. Names and metadata cannot select a tier.

- For [Polar orders](https://polar.sh/docs/api-reference/webhooks/order.paid), the relay checks `data.product_id` on paid `order.paid` events.
- For Stripe, subscribe to `checkout.session.completed` and `checkout.session.async_payment_succeeded` for [delayed payments](https://docs.stripe.com/checkout/fulfillment).
  The relay reads [Checkout line items](https://docs.stripe.com/api/checkout/sessions/line_items) and matches `price.product`. Mixed carts receive no key.

The endpoint receives `{ email, orderId, tier, licenseKey }` with a non-expiring key.
Honor `Idempotency-Key: pulld-license:<provider>:<orderId>` to prevent duplicate delivery during retries.
The relay records successful deliveries in `license_deliveries` without storing keys. It acknowledges later duplicates without sending another request.
Configuration errors return `503`. Failed Stripe lookups and failed deliveries return `502` so the provider can retry.

### Send Stripe Pro keys through Resend

Use a dedicated Stripe Pro price. Configure the signing keys, webhook and price before advertising the Payment Link.
Leave both `PULLD_LICENSE_DELIVERY_URL` and `PULLD_LICENSE_DELIVERY_TOKEN` unset.
Mixing delivery methods hides checkout.

1. Verify your sender domain in Resend. Store a sending-only key as the Worker secret `PULLD_LICENSE_RESEND_API_KEY`.
2. Set `PULLD_LICENSE_RESEND_FROM` to one bare sender address on that domain, such as `keys@example.org`.
3. For Stripe sandbox orders, use [Resend's test address](https://resend.com/docs/dashboard/emails/send-test-emails) `delivered@resend.dev` at checkout.
   The relay refuses other sandbox buyers. The test address simulates delivery without a real inbox.

The [email request](https://resend.com/docs/api-reference/emails/send-email) sends the signed key to the buyer. Resend receives the address and key.
The relay records acceptance only after Resend returns a message ID. Check delivery and bounces in Resend.
The relay stores a fingerprint and first attempt time in `license_delivery_attempts` until acceptance.
It reuses the order's [idempotency key](https://resend.com/docs/dashboard/emails/idempotency-keys) for identical retries within 23 hours.
Resend retains that key for 24 hours. Keep retries on the same Resend account.
After 23 hours, or if the message changes, the relay returns `503` for an unresolved order.
Check the Stripe order and Resend logs before manual fulfillment. Never assume a missing acknowledgement means the email failed.

### Offer a one-time key on pulld.dev

Leave `PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID` unset until the delivery service and webhook work.
The site reads `GET https://relay.pulld.dev/license/checkout` when the license section enters view.
It only links to live US$49 checkouts on `buy.stripe.com`. Stripe displays the final total.
Self-hosted relays can configure their own prices.

1. Configure the Stripe webhook and delivery settings above. Require a buyer email.
2. Create a [Stripe Payment Link](https://docs.stripe.com/payment-links) for the Pro product with one fixed, positive one-time price.
   Set `PULLD_LICENSE_STRIPE_PRICE_ID` to its price ID (`price_…`).
   Keep quantity at one. Disable adjustable quantities, promotion codes and optional items.
3. Grant the restricted key read access to Payment Links and Checkout Sessions.
4. Use a separate relay for sandbox orders. Use a test restricted key and a separate Ed25519 pair.
   Set `PULLD_LICENSE_PUBLIC_KEY` to the matching test public key.
5. Set `PULLD_LICENSE_STRIPE_PAYMENT_LINK_ID` to the sandbox link ID (`plink_…`).
   Check the returned URL and complete a sandbox payment. With a custom receiver, verify the key against the test public key.
   With Resend, check the simulated delivery event. Retry the same event and confirm a single delivery.
6. For sales, repeat setup on the public relay with live Stripe settings and a signing key matching the CLI's embedded key.
   Confirm delivery before setting the live link ID.

The relay caches Stripe link checks for up to one minute.
To stop sales, deactivate the link in Stripe and unset the link ID. Keep the webhook active for paid orders.
The relay checks delivery configuration. It cannot confirm receipt by the buyer.
Run `pnpm exec vitest run test/license-webhook.test.ts test/license-checkout.test.ts` for a local simulation without Stripe or email.
