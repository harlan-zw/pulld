# Pulld Cloudflare Relay

Deploy a private relay on Cloudflare Workers and Durable Objects for Pulld jobs, snapshots, webhooks, and WebSocket event streams.
The Durable Object hibernates when idle, so idle connections cost zero compute duration.

Your local agent provider credentials never touch the relay.
For a personal public repository, [connect GitHub](../docs/guides/first-review.md#connect-github) through `https://relay.pulld.dev`.
For local reviews, skip relay setup entirely.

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
| `POST` | `/webhooks/license` | Optional Polar/Stripe billing webhook that mints `pulld_lic_v1` Ed25519 tokens and forwards them to `PULLD_LICENSE_DELIVERY_URL`. Returns `404` when disabled. |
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

- **License-minting webhook (`POST /webhooks/license`)**: Disabled (returns `404`) until both `PULLD_LICENSE_SIGNING_KEY` (Ed25519 PKCS#8 PEM) and `PULLD_LICENSE_WEBHOOK_SECRET` are set.
  - Verifies Polar Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature`, supporting `whsec_` base64 and raw UTF-8 secrets) or Stripe (`stripe-signature` `t=...,v1=...`) with constant-time HMAC-SHA256 and a 5-minute replay window.
  - On `order.paid` (Polar) or paid `checkout.session.completed` (Stripe), mints a non-expiring `pulld_lic_v1` token (`hideBranding: true`) and POSTs `{ email, orderId, tier, licenseKey }` to `PULLD_LICENSE_DELIVERY_URL` (with optional `Authorization: Bearer <PULLD_LICENSE_DELIVERY_TOKEN>` and `Idempotency-Key: pulld-license:<provider>:<orderId>`).
  - Fails closed with `503` when `PULLD_LICENSE_DELIVERY_URL` is unset and `502` if delivery fails so Polar or Stripe retries automatically. Raw license keys are never returned to the webhook caller or stored in Durable Object SQLite.
  - Delivered `(provider, orderId)` pairs are deduplicated in the Durable Object `license_deliveries` table after a 2xx delivery response, so retries after success return `200` (`duplicate: true`) without re-sending email.
