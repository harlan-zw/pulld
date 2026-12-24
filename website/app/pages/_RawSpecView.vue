<script setup lang="ts">
import { automaticReviewSteps, doctorCommand, reviewCommand, selfHostCommand, skillCommand, skillPrompt, uiCommand } from '~/quickstart'

const installSpec = [
  '# Optional coding agent skill. Install from your project.',
  skillCommand,
  `# Ask in a new chat. ${skillPrompt}`,
  '',
  '# Review a local Git checkout with changes. No GitHub login required.',
  doctorCommand,
  reviewCommand,
  '',
  '# Optional GitHub Actions reviews on your personal public repository',
  ...automaticReviewSteps.flatMap(step => [`# ${step.detail}`, step.command]),
  '# Remove --dry-run to set both variables and write the workflow.',
  '# Review and commit the workflow. Open a PR from this repository.',
  uiCommand,
  '',
  '# Optional self-hosting from the root of a harlan-zw/pulld clone',
  selfHostCommand,
].join('\n')
</script>

<template>
  <main class="min-h-screen bg-obsidian text-chalk font-mono px-5 py-10 wrap-anywhere">
    <div class="max-w-3xl mx-auto space-y-6">
      <div class="flex flex-wrap items-center justify-between gap-4 border-b border-white/15 pb-4">
        <div class="flex items-center gap-3">
          <PulldemonMark :size="22" />
          <strong class="text-sm">Pulldemon /raw</strong>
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
            Review a local change
          </h1>
          <p class="text-sm leading-relaxed text-chalk/85">
            Use Node.js 24+, Bubblewrap on Linux, and a compatible agent provider. A real Claude login on a real Mac is not tested yet.
            Your own Claude login reviews your own changes. On Linux, your ChatGPT login does too, with <code>--driver codex</code>.
            Sandboxed OpenCode requires a local API key.
            From 0.28.1, OpenCode also needs a model: set <code>PULLD_OPENCODE_MODEL</code>, such as <code>openai/gpt-5.5</code>.
            Your provider receives your diff and review context.
            Pulldemon prints results in the terminal by default.
          </p>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Local trial and optional GitHub setup
          </h2>
          <div class="rounded-lg border border-white/10 overflow-hidden">
            <CodeBlock :code="installSpec" lang="bash" class="!p-4 !text-sm whitespace-pre-wrap [&_.shj-cmnt]:text-chalk/70" />
          </div>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Public relay, encrypted snapshots, self-host, and two-plane architecture
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>GitHub login generates an X25519 key pair. GitHub Actions needs the PULLD_PUBLIC_KEY variable to encrypt snapshots before upload.</li>
            <li>Only the snapshot is encrypted. The relay can read the rest of the job: the prompt, log lines, findings and proposed patches, which contain code.</li>
            <li>The review-only setup writes a workflow and sets PULLD_RELAY_URL and PULLD_PUBLIC_KEY via the GitHub CLI.</li>
            <li>Plane 1 (Zero-YAML reviews): Private GitHub App sends webhooks to your Cloudflare Relay (diff inspected on the relay side without snapshot E2EE). Local daemon dials out over WSS with zero open ports and zero workflow YAML per repo.</li>
            <li>Plane 2 (Verified patches and monitors): Reusable GitHub Actions workflows (pulld.yml@v0, monitors.yml@v0) sign in with OIDC (id-token: write), run verify inside Bubblewrap, and keep tool-secrets off your daemon.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Execution lanes, local UI, and monitors
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Execution lanes: ~/.config/pulld/profile.yaml splits fast read-only lanes.review from verified lanes.patch with maxConcurrency, maxJobsPerDay, minPriorityWhenDegraded, and optional opt-in craft skills.</li>
            <li>Local web UI: npx pulldemon ui starts a loopback-only dashboard at http://127.0.0.1:4319 with per-run bearer token auth to inspect lanes, agent providers, recent jobs, and pause or resume work.</li>
            <li>Built-in monitors (monitors.yml@v0): ci-review, dependency-updates (with package-release-notes), eval-review, security-audit, plus custom script: monitors with runner-scoped tool-secrets.</li>
            <li>Laptop wake catch-up: pulld monitors run triggers only due workflows safely after wake. The service can do this too: install Pulldemon first, then run pulldemon service install --with-catchup.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-3">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Failover and licensing
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Rate-limit failover: Rotates local agent providers automatically on 429 without losing SQLite workflow run state.</li>
            <li>Every feature ships free under MIT. Each review summary links to Pulldemon once.</li>
            <li>Optional one-time keys remove the promotional link. The automated review disclosure remains visible. Keep PULLD_LICENSE_KEY in the publisher environment or GitHub Actions secrets. <NuxtLink to="/#license" class="text-mint underline">Check availability</NuxtLink>.</li>
          </ul>
        </section>

        <section class="p-5 sm:p-6 space-y-2">
          <h2 class="text-xs font-bold uppercase tracking-wider text-hazard">
            Four-layer trust boundary
          </h2>
          <ul class="list-disc pl-5 space-y-2 text-sm leading-relaxed text-chalk/85">
            <li>Layer 1: External forks run zero-checkout untrusted mode; base-branch .pulld.yaml and W·C·E verdict gates cannot be weakened by a PR.</li>
            <li>Layer 2: X25519 + AES-256-GCM snapshot E2EE, signed GitHub App webhooks, OIDC (id-token: write), and outbound WSS with zero open ports.</li>
            <li>Layer 3: Daemon profile blocks edits to protectedPaths and strips PULLD_DAEMON_TOKEN before spawning agent providers.</li>
            <li>Layer 4: Linux systemd --user + per-job bwrap (--unshare-pid --tmpfs "$HOME"), or read-only Docker masks ~/.ssh, ~/.config/gh, ~/.config/pulld/e2ee.key, daemon.env, and local repos.</li>
          </ul>
        </section>
      </div>
    </div>
  </main>
</template>
