<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { computed, ref } from 'vue'

export type ProviderId = 'claude' | 'codex' | 'agy' | 'opencode' | 'ollama'
type DockCommandId = 'login' | 'init' | 'service' | 'ui'

const activeProvider = defineModel<ProviderId>('provider', { default: 'claude' })

const providers: { id: ProviderId, icon: string, colorClass: string }[] = [
  { id: 'claude', icon: 'i-simple-icons-claude', colorClass: 'text-brand-claude' },
  { id: 'codex', icon: 'i-simple-icons-openai', colorClass: 'text-brand-codex' },
  { id: 'opencode', icon: 'i-simple-icons-opencode', colorClass: 'text-brand-opencode' },
  { id: 'ollama', icon: 'i-simple-icons-ollama', colorClass: '' },
  { id: 'agy', icon: 'i-simple-icons-googlegemini', colorClass: 'text-brand-agy' },
]

const dockCommands: { id: DockCommandId, label: string, cmd: string }[] = [
  { id: 'login', label: '1. login', cmd: 'npx pulldemon login' },
  { id: 'init', label: '2. init', cmd: 'npx pulldemon init' },
  { id: 'service', label: '3. service', cmd: 'npx pulldemon service install' },
  { id: 'ui', label: '4. ui', cmd: 'npx pulldemon ui' },
]

const activeDock = ref<DockCommandId>('login')
const activeCmd = computed(() => dockCommands.find(item => item.id === activeDock.value)?.cmd ?? 'npx pulldemon login')
const { copy, copied } = useClipboard({ source: activeCmd })
</script>

<template>
  <div class="hero-sweep flex flex-col justify-between">
    <header class="pulld-wrap w-full pt-4 pb-1.5 flex items-center justify-between gap-4 relative z-20">
      <NuxtLink
        to="/"
        class="inline-flex items-center gap-2.5 min-h-11 font-extrabold text-[19px] tracking-[-0.04em] text-ink"
        aria-label="Pulldemon home"
      >
        <PulldemonMark :size="26" />
        <span>pulldemon</span>
      </NuxtLink>

      <nav class="hidden md:flex items-center gap-4 lg:gap-6 text-sm font-semibold text-ink/72" aria-label="Primary">
        <a href="#how-it-works" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">How it works</a>
        <a href="#sandbox" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">Sandbox</a>
        <a href="#policy" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">Policy</a>
        <a href="#providers" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">Providers</a>
        <a href="#monitors" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">Monitors</a>
        <a href="#compare" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">Compare</a>
        <a href="#license" class="min-h-11 inline-flex items-center whitespace-nowrap hover:text-ink transition-colors">License</a>
      </nav>

      <div class="flex items-center gap-2">
        <a
          href="https://github.com/harlan-zw/pulld"
          target="_blank"
          rel="noopener"
          class="inline-flex items-center gap-1.5 min-h-11 px-3.5 rounded-full border border-ink/18 bg-white/75 hover:bg-white hover:border-ink/40 font-mono text-[13px] font-semibold text-ink transition-colors"
        >
          <UIcon name="i-simple-icons-github" class="size-3.5" aria-hidden="true" />
          <span>GitHub</span>
        </a>
        <NuxtLink
          to="/raw"
          class="inline-flex items-center min-h-11 px-3.5 rounded-full border border-ink/18 bg-white/75 hover:bg-white hover:border-ink/40 font-mono text-[13px] font-semibold text-ink transition-colors"
        >
          /raw
        </NuxtLink>
      </div>
    </header>

    <section class="hero-stage-outer relative w-full max-w-[1440px] mx-auto flex flex-col justify-start overflow-hidden">
      <img
        src="/brand/hero-stage.webp"
        alt="Hazard Yellow coiled pipe-cleaner Pulldemon figurine inside a clear Gachapon capsule beside a small retro desktop Gachapon dispenser on a pale stone bench"
        width="1344"
        height="756"
        fetchpriority="high"
        class="hero-bg-photo"
      >

      <div class="poster-lockup relative z-10 flex flex-col items-center pt-4 px-5 md:px-7">
        <div class="poster-row-1 flex items-center justify-center gap-6 lg:gap-9">
          <h1 class="pulld-poster-word poster-giant text-ink">
            STOP PAYING
            <span class="sr-only"> FOR PR BOTS.</span>
          </h1>

          <div class="poster-notch max-w-[380px] flex flex-col gap-3.5">
            <p class="text-[16.5px] font-semibold leading-[1.42] text-ink/90">
              Run GitHub PR reviews with your own local claude, codex, or ollama. Sandboxed in bwrap. Zero CI API keys.
            </p>
            <div class="notch-actions flex flex-wrap items-center gap-2.5">
              <a href="#how-it-works" class="pulld-pill-ink">
                <span class="size-2 rounded-full bg-mint inline-block" aria-hidden="true" />
                Run first review
              </a>
              <a href="#sandbox" class="pulld-pill-outline">
                See the sandbox
                <UIcon name="i-lucide-arrow-right" class="size-3.5" aria-hidden="true" />
              </a>
            </div>
          </div>
        </div>

        <div class="poster-row-2 mt-3.5">
          <div class="pulld-poster-word poster-giant text-ink" aria-hidden="true">
            FOR PR BOTS.
          </div>
        </div>
      </div>

      <div class="workbench-spacer" aria-hidden="true" />
    </section>

    <div class="relative z-15 bg-chalk/92 border-y border-ink/13">
      <div class="pulld-wrap py-3 flex flex-wrap items-center justify-between gap-3.5">
        <div class="flex flex-wrap items-center gap-3">
          <span class="text-sm font-bold text-ink-muted">Works with</span>
          <ul class="flex flex-wrap items-center gap-2" aria-label="Supported local agent providers">
            <li v-for="p in providers" :key="p.id">
              <button
                type="button"
                class="min-h-11 sm:min-h-9 px-3.5 rounded-full border font-mono text-[13px] font-semibold cursor-pointer transition-colors inline-flex items-center gap-2"
                :class="activeProvider === p.id
                  ? 'bg-ink text-chalk border-ink'
                  : 'bg-white/85 text-ink border-ink/15 hover:border-ink/40'"
                @click="activeProvider = p.id"
              >
                <UIcon
                  :name="p.icon"
                  class="size-3.5 shrink-0"
                  :class="p.colorClass || (activeProvider === p.id ? 'text-chalk' : 'text-ink')"
                  aria-hidden="true"
                />
                <span>{{ p.id }}</span>
              </button>
            </li>
          </ul>
        </div>

        <div class="flex flex-wrap items-center gap-2 max-w-full">
          <div
            class="inline-flex rounded-full bg-ink/[0.06] border border-ink/12 p-0.5"
            role="tablist"
            aria-label="Quickstart CLI commands"
          >
            <button
              v-for="item in dockCommands"
              :key="item.id"
              type="button"
              role="tab"
              :aria-selected="activeDock === item.id"
              class="min-h-11 sm:min-h-8 px-2.5 rounded-full font-mono text-xs font-semibold cursor-pointer transition-colors whitespace-nowrap"
              :class="activeDock === item.id
                ? 'bg-ink text-chalk'
                : 'text-ink/70 hover:text-ink'"
              @click="activeDock = item.id"
            >
              {{ item.label }}
            </button>
          </div>

          <div class="pulld-cli-dock">
            <span class="font-mono text-[13px] font-bold text-mint select-none">$</span>
            <code class="font-mono text-[13px] text-chalk truncate">{{ activeCmd }}</code>
            <button
              type="button"
              class="min-h-11 sm:min-h-9 px-4 rounded-full bg-mint text-obsidian font-mono text-[13px] font-bold hover:bg-mint-hover cursor-pointer transition-colors"
              @click="copy()"
            >
              {{ copied ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hero-sweep {
  background: linear-gradient(90deg, #e1ddd2 0%, #f0ede5 50%, #f0ece3 100%);
}

.hero-stage-outer {
  min-height: clamp(670px, calc(100svh - 128px), 840px);
}

.hero-bg-photo {
  position: absolute;
  left: 50%;
  bottom: 0;
  transform: translateX(-50%);
  width: min(1440px, 100%);
  height: 750px;
  object-fit: cover;
  object-position: center bottom;
  pointer-events: none;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 18%, black 100%);
  mask-image: linear-gradient(to bottom, transparent 0%, black 18%, black 100%);
}

.poster-giant {
  font-size: clamp(3.4rem, 8vw, 7.2rem);
  white-space: nowrap;
}

.workbench-spacer {
  min-height: 360px;
}

@media (max-width: 768px) {
  .hero-stage-outer {
    min-height: 0;
  }

  .poster-lockup {
    gap: 4px;
    padding-bottom: 14px;
  }

  .poster-row-1 {
    display: contents;
  }

  .poster-row-1 .poster-giant {
    order: 1;
  }

  .poster-row-2 {
    order: 2;
    margin-top: 2px;
  }

  .poster-notch {
    order: 3;
    align-items: center;
    text-align: center;
    margin-top: 12px;
  }

  .notch-actions {
    justify-content: center;
  }

  .hero-bg-photo {
    position: relative;
    left: auto;
    bottom: auto;
    transform: none;
    width: 100%;
    height: auto;
    aspect-ratio: 16 / 10;
    order: 4;
    -webkit-mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 100%);
    mask-image: linear-gradient(to bottom, transparent 0%, black 14%, black 100%);
  }

  .workbench-spacer {
    display: none;
  }
}
</style>
