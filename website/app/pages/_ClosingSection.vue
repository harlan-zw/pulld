<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { ref } from 'vue'

const installCmd = 'npx pulldemon login'
const { copy, copied } = useClipboard({ source: installCmd })

const openFaq = ref<number | null>(0)

const faqItems = [
  {
    q: 'Do my Claude or Codex logins or source code leak through relay.pulld.dev?',
    a: 'Local CLIs stay inside per-job bwrap, Seatbelt, or Docker on your machine. On Plane 2 GitHub Actions runs (pulld.yml, monitors.yml, run.yml), setting PULLD_PUBLIC_KEY seals snapshots with X25519 + AES-256-GCM before upload so relay.pulld.dev routes ciphertext only. Plane 1 GitHub App webhooks inspect the diff on the relay side without snapshot E2EE; clone harlan-zw/pulld and run npx pulldemon relay deploy --dir ./relay --owners <login> to self-host.',
  },
  {
    q: 'Are external fork pull requests safe to review?',
    a: 'Yes. Fork reviews run with zero code checkout and trust-tier: untrusted. Rules always load from your base branch, and lanes.review disables MCPs by default.',
  },
  {
    q: 'What happens when a provider hits a rate limit or my laptop sleeps?',
    a: 'Pulld rotates to your next local agent provider on 429 errors. On wake, pulld monitors run catches up due scheduled workflows safely, or an optional BYO API-key sleep fallback handles read-only reviews on your relay.',
  },
  {
    q: 'How do I run Pulld as a background service on macOS, Linux, or Windows?',
    a: 'Run npx pulldemon service install. macOS installs a launchd agent with Seatbelt, Linux installs a systemd --user unit with per-job bwrap, and Windows runs the hardened read-only Docker container (--cap-drop=ALL).',
  },
]
</script>

<template>
  <div>
    <section class="pulld-band-chalk !pb-0">
      <div class="pulld-wrap space-y-16">
        <div class="max-w-3xl mx-auto divide-y divide-ink/12 border-y border-ink/12">
          <div v-for="(item, idx) in faqItems" :key="item.q">
            <button
              type="button"
              class="w-full min-h-14 flex items-center justify-between gap-4 py-4.5 text-left text-base font-bold text-ink cursor-pointer hover:text-vermilion-aa transition-colors"
              :aria-expanded="openFaq === idx"
              :aria-controls="`faq-panel-${idx}`"
              @click="openFaq = openFaq === idx ? null : idx"
            >
              <span>{{ item.q }}</span>
              <span
                class="inline-flex size-7 shrink-0 items-center justify-center rounded-full border border-ink/20 font-mono text-sm text-ink/75"
                aria-hidden="true"
              >
                {{ openFaq === idx ? '−' : '+' }}
              </span>
            </button>
            <p
              v-if="openFaq === idx"
              :id="`faq-panel-${idx}`"
              class="pb-5 pr-10 text-[15px] leading-relaxed text-ink/75"
            >
              {{ item.a }}
            </p>
          </div>
        </div>

        <div class="pt-4 text-center flex flex-col items-center gap-6">
          <h2 class="pulld-poster-word text-[clamp(2.9rem,7.6vw,6.1rem)] text-ink">
            PULL CLEAN. SHIP SAFE.
          </h2>

          <div class="flex flex-wrap items-center justify-center gap-3">
            <a
              href="https://github.com/harlan-zw/pulld"
              target="_blank"
              rel="noopener"
              class="pulld-pill-ink"
            >
              <UIcon name="i-simple-icons-github" class="size-4" aria-hidden="true" />
              Deploy from GitHub
            </a>

            <div class="pulld-cli-dock">
              <span class="font-mono text-[13px] font-bold text-mint select-none">$</span>
              <code class="font-mono text-[13px] text-chalk truncate">{{ installCmd }}</code>
              <button
                type="button"
                class="min-h-9 px-4 rounded-full bg-mint text-obsidian font-mono text-[13px] font-bold hover:bg-mint-hover cursor-pointer transition-colors"
                @click="copy()"
              >
                {{ copied ? 'Copied' : 'Copy' }}
              </button>
            </div>
          </div>

          <!-- Unboxed mascot studio photo melted seamlessly into Warm Chalk -->
          <div class="mt-2 w-64 sm:w-76 -mb-3 select-none pointer-events-none" aria-hidden="true">
            <img
              src="/brand/state-verified-blend.webp"
              alt=""
              width="428"
              height="358"
              loading="lazy"
              decoding="async"
              class="w-full h-auto block pulld-mascot-melt"
            >
          </div>
        </div>
      </div>
    </section>

    <footer class="bg-obsidian text-chalk py-9">
      <div class="pulld-wrap flex flex-wrap items-center justify-between gap-4">
        <NuxtLink
          to="/"
          class="inline-flex items-center gap-2.5 min-h-11 font-extrabold text-[18px] tracking-[-0.04em] text-chalk"
          aria-label="Pulldemon home"
        >
          <PulldemonMark :size="24" />
          <span>pulldemon</span>
        </NuxtLink>

        <div class="flex flex-wrap items-center gap-x-5 gap-y-2 text-sm font-medium text-chalk/72">
          <a href="#how-it-works" class="inline-flex items-center min-h-11 hover:text-white transition-colors">How it works</a>
          <a href="#sandbox" class="inline-flex items-center min-h-11 hover:text-white transition-colors">Sandbox</a>
          <a href="#policy" class="inline-flex items-center min-h-11 hover:text-white transition-colors">Policy</a>
          <a href="#providers" class="inline-flex items-center min-h-11 hover:text-white transition-colors">Providers</a>
          <a href="#monitors" class="inline-flex items-center min-h-11 hover:text-white transition-colors">Monitors</a>
          <a href="#compare" class="inline-flex items-center min-h-11 hover:text-white transition-colors">Compare</a>
          <a href="#license" class="inline-flex items-center min-h-11 hover:text-white transition-colors">License</a>
          <a
            href="https://github.com/harlan-zw/pulld/blob/main/COMPLIANCE.md"
            target="_blank"
            rel="noopener"
            class="inline-flex items-center min-h-11 hover:text-white transition-colors"
          >
            Compliance
          </a>
          <a
            href="https://github.com/harlan-zw/pulld"
            target="_blank"
            rel="noopener"
            class="inline-flex items-center min-h-11 hover:text-white transition-colors"
          >
            GitHub
          </a>
          <NuxtLink
            to="/raw"
            class="inline-flex items-center min-h-11 sm:min-h-9 px-3 rounded-md border border-white/18 bg-white/5 font-mono text-[13px] font-bold text-chalk hover:border-hazard hover:text-hazard transition-colors"
          >
            /raw
          </NuxtLink>
          <span class="font-mono text-[13px] text-chalk/48">MIT License</span>
        </div>
      </div>
    </footer>
  </div>
</template>
