<script setup lang="ts">
const installSpec = `# 1. 30-second local review (no cloud setup)
pnpm add -g pulldemon
pulld doctor
pulld review --base main
pulld review --pr 42 --post

# 2. 60-second Plane 1 setup (zero workflow YAML per repo)
git clone https://github.com/harlan-zw/pulld.git
cd pulld/relay && pnpm install && pnpm deploy
export PULLD_RELAY_URL="https://pulld-relay.<subdomain>.workers.dev"
pulld app create --relay "$PULLD_RELAY_URL" --wrangler-dir ./relay
pulld init --relay "$PULLD_RELAY_URL"
pulld start
pulld doctor --relay "$PULLD_RELAY_URL"

# 3. Opt-in Plane 2 (GitHub Actions build verify and repair patches)
pulld onboard owner/repo --relay-url "$PULLD_RELAY_URL" --dry-run
pulld onboard owner/repo --relay-url "$PULLD_RELAY_URL"`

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
            Self-hosted pull request review CLI and daemon. Runs your signed-in local claude, codex, opencode, agy, or ollama (OpenAI-compatible HTTP) agent providers inside Bubblewrap (bwrap), macOS Seatbelt, or hardened Docker with zero uploaded provider keys.
          </p>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Two-plane architecture
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Plane 1 (Zero-YAML reviews): Private GitHub App sends webhooks to your Cloudflare Relay. Local pulld start dials out over WSS with zero open ports, zero workflow YAML per repo, zero GitHub tokens on your machine, and zero Actions minutes.</li>
            <li>Plane 2 (Opt-in verify and repair): GitHub Actions (pulld-exec.yml) signs in with OIDC (id-token: write), runs verify inside Bubblewrap, and keeps tool-secrets off your daemon.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Quickstart (local, Plane 1, Plane 2)
          </h2>
          <div class="rounded-lg border border-white/10 overflow-hidden">
            <CodeBlock :code="installSpec" lang="bash" class="!p-4 !text-[13px]" />
          </div>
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
            <li>Layer 2: Plane 1 uses signed GitHub App webhooks; Plane 2 uses OIDC (id-token: write). Daemon dials out over WSS with zero open ports.</li>
            <li>Layer 3: Daemon profile blocks edits to protectedPaths and strips PULLD_DAEMON_TOKEN before spawning agent providers.</li>
            <li>Layer 4: Linux bwrap (--unshare-pid --tmpfs "$HOME"), macOS Seatbelt, or read-only Docker masks ~/.ssh, ~/.config/gh, daemon.env, and local repos.</li>
          </ul>
        </section>
      </div>
    </div>
  </main>
</template>
