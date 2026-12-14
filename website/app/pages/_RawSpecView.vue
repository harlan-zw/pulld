<script setup lang="ts">
const installSpec = `# 1. 60-second zero-infra setup on https://relay.pulld.dev (X25519 + AES-256-GCM E2EE)
npx pulldemon login
npx pulldemon init
npx pulldemon service install
npx pulldemon ui

# 2. Optional: self-host your own Cloudflare Workers + Durable Objects relay (from repo clone)
git clone https://github.com/harlan-zw/pulld.git
npx pulldemon relay deploy --dir ./pulld/relay --name pulld-relay --owners <your-github-login>

# 3. Control execution lanes live (review vs patch)
pulld status
pulld pause patch
pulld resume patch

# 4. Onboard repositories with built-in monitors (monitors.yml@v0)
pulld onboard owner/repo --relay-url https://relay.pulld.dev --monitors ci-review,dependency-updates,eval-review,security-audit --dir .
pulld monitors run --repo owner/repo --workflow pulld-monitors.yml --interval-hours 24 --dry-run`

const fallbackAndLicenseSpec = `# Optional BYO API-key sleep fallback on your Cloudflare Relay (read-only reviews)
pnpm exec wrangler secret put PULLD_FALLBACK_API_KEY
# Configure in relay env: PULLD_FALLBACK_PROVIDER=anthropic|openai
# Optional guards: PULLD_FALLBACK_ALLOWED_OWNERS, PULLD_FALLBACK_BUDGET_PER_HOUR

# Optional offline Ed25519 white-label license key (zero network calls)
export PULLD_LICENSE_KEY="pulld_lic_v1.<payload>.<sig>"
# Or set licenseKey in .pulld.yaml or profile.yaml`
</script>

<template>
  <main class="min-h-screen bg-obsidian text-chalk font-mono px-5 py-10">
    <div class="max-w-3xl mx-auto space-y-6">
      <div class="flex flex-wrap items-center justify-between gap-4 border-b border-white/15 pb-4">
        <div class="flex items-center gap-3">
          <PulldemonMark :size="22" />
          <strong class="text-sm">pulldemon / pulld (/raw)</strong>
        </div>
        <NuxtLink
          to="/"
          class="inline-flex items-center min-h-11 px-4 rounded-full bg-mint text-obsidian text-[13px] font-bold hover:bg-mint-hover transition-colors"
        >
          Exit /raw
        </NuxtLink>
      </div>

      <div class="pulld-instrument divide-y divide-white/10">
        <section class="p-5 sm:p-6 space-y-2">
          <h1 class="text-xs font-bold uppercase tracking-wider text-hazard">
            What it is
          </h1>
          <p class="text-sm leading-relaxed text-chalk/85">
            Local pull request review CLI and daemon. Runs your signed-in local claude, codex, opencode, agy, or ollama (OpenAI-compatible HTTP) agent providers inside Bubblewrap (bwrap), macOS Seatbelt, or hardened Docker with zero uploaded provider keys.
          </p>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Public E2EE relay, self-host, and two-plane architecture
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Zero-knowledge Plane 2 snapshots on https://relay.pulld.dev: npx pulldemon login signs in via GitHub OAuth, writes 0600 credentials and an X25519 keypair (~/.config/pulld/e2ee.key), and prints PULLD_PUBLIC_KEY. Plane 2 GitHub Actions workflows (pulld.yml@v0, monitors.yml@v0, run.yml@v0, action.yml) seal snapshots with X25519 + HKDF-SHA256 + AES-256-GCM before upload so the relay routes opaque ciphertext only.</li>
            <li>Self-host relay: Clone harlan-zw/pulld and run npx pulldemon relay deploy --dir ./pulld/relay --owners &lt;github-login&gt; to deploy your own Cloudflare Workers + Durable Objects relay.</li>
            <li>Plane 1 (Zero-YAML reviews): Private GitHub App sends webhooks to your Cloudflare Relay (diff inspected on the relay side without snapshot E2EE). Local daemon dials out over WSS with zero open ports and zero workflow YAML per repo.</li>
            <li>Plane 2 (Verified patches and monitors): Reusable GitHub Actions workflows (pulld.yml@v0, monitors.yml@v0) sign in with OIDC (id-token: write), run verify inside Bubblewrap, and keep tool-secrets off your daemon.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Quickstart (60s login, init, OS service, local UI, lanes, monitors)
          </h2>
          <div class="rounded-lg border border-white/10 overflow-hidden">
            <CodeBlock :code="installSpec" lang="bash" class="!p-4 !text-[13px]" />
          </div>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Execution lanes, local UI, and monitors
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Execution lanes: ~/.config/pulld/profile.yaml splits fast read-only lanes.review from verified lanes.patch with maxConcurrency, maxJobsPerDay, minPriorityWhenDegraded, and optional opt-in craft skills.</li>
            <li>Local web UI: npx pulldemon ui starts a loopback-only dashboard at http://127.0.0.1:4319 with per-run bearer token auth to inspect lanes, agent providers, recent jobs, and pause or resume work.</li>
            <li>Built-in monitors (monitors.yml@v0): ci-review, dependency-updates (with package-release-notes), eval-review, security-audit, plus custom script: monitors with runner-scoped tool-secrets.</li>
            <li>Laptop wake catch-up: pulld monitors run (or pulld service install --with-catchup) triggers only due workflows safely after wake.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Failover, sleep fallback, and white-label license
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Rate-limit failover: Rotates local agent providers automatically on 429 without losing SQLite workflow run state.</li>
            <li>BYO sleep fallback: When your local machine is asleep, your Cloudflare Relay can run read-only diff reviews using your own Anthropic or OpenAI API key, capped per hour and scoped to allowed owners.</li>
            <li>MIT forever: Every feature ships free under MIT with one subtle Reviewed locally via pulldemon footer.</li>
            <li>White-label key: One-time offline Ed25519 key (PULLD_LICENSE_KEY or licenseKey in .pulld.yaml) hides the footer or renders a signed customFooter with zero network calls and zero telemetry.</li>
          </ul>
          <div class="rounded-lg border border-white/10 overflow-hidden">
            <CodeBlock :code="fallbackAndLicenseSpec" lang="bash" class="!p-4 !text-[13px]" />
          </div>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Four-layer trust boundary
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Layer 1: External forks run zero-checkout untrusted mode; base-branch .pulld.yaml and W·C·E verdict gates cannot be weakened by a PR.</li>
            <li>Layer 2: X25519 + AES-256-GCM snapshot E2EE, signed GitHub App webhooks, OIDC (id-token: write), and outbound WSS with zero open ports.</li>
            <li>Layer 3: Daemon profile blocks edits to protectedPaths and strips PULLD_DAEMON_TOKEN before spawning agent providers.</li>
            <li>Layer 4: Linux systemd --user + per-job bwrap (--unshare-pid --tmpfs "$HOME"), macOS launchd + Seatbelt, or read-only Docker masks ~/.ssh, ~/.config/gh, ~/.config/pulld/e2ee.key, daemon.env, and local repos.</li>
          </ul>
        </section>
      </div>
    </div>
  </main>
</template>
