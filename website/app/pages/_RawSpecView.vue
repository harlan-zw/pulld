<script setup lang="ts">
const installSpec = `# 1. Deploy your Cloudflare Worker relay and configure auth
git clone https://github.com/harlan-zw/pulld.git
cd pulld/relay && pnpm install && pnpm deploy
pnpm exec wrangler secret put PULLD_DAEMON_TOKEN
pnpm exec wrangler secret put PULLD_OIDC_ALLOWED_REPOS
export PULLD_RELAY_URL="https://pulld-relay.<subdomain>.workers.dev"

# 2. Install CLI, create daemon.env + bwrap unit (docs/guides/sandbox.md), and start
pnpm add -g pulldemon
pulld auth
pulld init --relay "$PULLD_RELAY_URL"
mkdir -p ~/.config/systemd/user
cp examples/sandbox/pulld-daemon-bwrap.service ~/.config/systemd/user/pulld-daemon.service
systemctl --user daemon-reload && systemctl --user enable --now pulld-daemon.service

# 3. Onboard a repository (preview first, then apply and commit generated workflow)
pulld onboard owner/repo --relay-url "$PULLD_RELAY_URL" --dry-run
pulld onboard owner/repo --relay-url "$PULLD_RELAY_URL"`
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
            Self-hosted pull request daemon for GitHub Actions. Runs your signed-in local claude, codex, agy, or opencode CLIs inside Bubblewrap (bwrap) or hardened Docker on your own machine with zero CI API keys.
          </p>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Three-step install
          </h2>
          <div class="rounded-lg border border-white/10 overflow-hidden">
            <CodeBlock :code="installSpec" lang="bash" class="!p-4 !text-[13px]" />
          </div>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Four-layer trust boundary
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Layer 1: GitHub Actions strips .git/hooks before dispatch; external forks run zero-checkout untrusted mode.</li>
            <li>Layer 2: GitHub Actions authenticates via OIDC (id-token: write); daemon dials out over WSS with zero open ports.</li>
            <li>Layer 3: Daemon profile blocks edits to protectedPaths and strips PULLD_DAEMON_TOKEN before spawning CLIs.</li>
            <li>Layer 4: Linux bwrap (--unshare-pid --tmpfs "$HOME") masks ~/.ssh, ~/.config/gh, daemon.env, and local repos.</li>
          </ul>
        </section>
      </div>
    </div>
  </main>
</template>
