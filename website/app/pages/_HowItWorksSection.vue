<script setup lang="ts">
import { useClipboard, useIntervalFn } from '@vueuse/core'
import { computed, ref } from 'vue'

type HopId = 1 | 2 | 3 | 4
type PlaneId = 'plane1' | 'plane2'

const activePlane = ref<PlaneId>('plane1')
const activeHop = ref<HopId>(1)
const paused = ref(false)
const cliIdx = ref(0)

const localClis = [
  { name: 'claude', icon: 'i-simple-icons-claude', color: 'text-brand-claude' },
  { name: 'codex', icon: 'i-simple-icons-openai', color: 'text-brand-codex' },
  { name: 'opencode', icon: 'i-simple-icons-opencode', color: 'text-brand-opencode' },
  { name: 'ollama', icon: 'i-simple-icons-ollama', color: 'text-chalk' },
]

useIntervalFn(() => {
  if (paused.value)
    return
  activeHop.value = (activeHop.value % 4 + 1) as HopId
  if (activeHop.value === 3)
    cliIdx.value = (cliIdx.value + 1) % localClis.length
}, 2100)

const activeCli = computed(() => localClis[cliIdx.value] ?? localClis[0]!)
const isPlane1 = computed(() => activePlane.value === 'plane1')

function selectHop(id: HopId) {
  paused.value = true
  activeHop.value = id
}

interface QuickstartStep {
  id: string
  title: string
  cmd: string
  detail: string
}

const quickstartSteps: QuickstartStep[] = [
  {
    id: 'local',
    title: '30-second local review',
    cmd: 'npx pulldemon review',
    detail: 'Run pulld review on any branch or PR with zero cloud setup.',
  },
  {
    id: 'app',
    title: '60-second GitHub App',
    cmd: 'pulld app create',
    detail: 'Register a private GitHub App with zero workflow YAML per repo.',
  },
  {
    id: 'doctor',
    title: 'Preflight check',
    cmd: 'pulld doctor',
    detail: 'Verify Node 24+, signed-in agent providers, OS sandbox, and relay health.',
  },
]

const copiedId = ref<string | null>(null)
const { copy } = useClipboard()

async function copyQuickstart(step: QuickstartStep) {
  await copy(step.cmd)
  copiedId.value = step.id
  setTimeout(() => {
    if (copiedId.value === step.id)
      copiedId.value = null
  }, 1600)
}
</script>

<template>
  <section id="how-it-works" class="pulld-band-dark !pb-16">
    <div class="pulld-wrap space-y-12">
      <div class="mx-auto max-w-2xl space-y-4 text-center">
        <h2 class="pulld-section-h2 text-chalk">
          How a PR runs on your machine.
        </h2>
        <p class="text-base sm:text-lg leading-relaxed text-chalk/68">
          <template v-if="isPlane1">
            Your private GitHub App sends PR events to your Cloudflare Relay. Your local daemon dials out over WSS with zero YAML per repo, zero GitHub tokens on your host, and zero Actions minutes.
          </template>
          <template v-else>
            Add <code class="font-mono text-[15px] text-chalk">pulld-exec.yml</code> only when a PR needs build verification or repair patches. GitHub Actions signs in over OIDC and runs verify inside Bubblewrap.
          </template>
        </p>

        <div class="pt-1 flex justify-center">
          <div
            class="inline-flex rounded-lg bg-white/[0.05] border border-white/10 p-1"
            role="tablist"
            aria-label="Pulldemon execution planes"
          >
            <button
              type="button"
              role="tab"
              :aria-selected="isPlane1"
              class="min-h-11 sm:min-h-9 px-3.5 rounded-md font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="isPlane1 ? 'bg-chalk text-ink' : 'text-chalk/70 hover:text-chalk'"
              @click="activePlane = 'plane1'"
            >
              Plane 1: Reviews (0 YAML)
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="!isPlane1"
              class="min-h-11 sm:min-h-9 px-3.5 rounded-md font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="!isPlane1 ? 'bg-chalk text-ink' : 'text-chalk/70 hover:text-chalk'"
              @click="activePlane = 'plane2'"
            >
              Plane 2: Verify &amp; repair (opt-in)
            </button>
          </div>
        </div>
      </div>

      <!-- Open Obsidian stage -->
      <div
        class="max-w-5xl mx-auto"
        @mouseenter="paused = true"
        @mouseleave="paused = false"
      >
        <div
          class="grid grid-cols-1 lg:grid-cols-[1fr_auto_1fr_auto_1.25fr_auto_1fr] gap-5 lg:gap-0 items-center"
          role="tablist"
          aria-label="How Pulldemon works"
        >
          <!-- 1. GitHub entry -->
          <button
            type="button"
            role="tab"
            :aria-selected="activeHop === 1"
            class="flex flex-col items-center text-center gap-3.5 py-4 px-3 rounded-xl transition-all duration-300 cursor-pointer"
            :class="activeHop === 1 ? 'scale-[1.04]' : 'opacity-72 hover:opacity-100'"
            @click="selectHop(1)"
          >
            <div
              class="size-16 rounded-2xl border flex items-center justify-center transition-all duration-300"
              :class="activeHop === 1
                ? 'border-chalk/55 bg-panel shadow-[0_0_32px_-6px_rgba(242,239,232,0.35)]'
                : 'border-white/12 bg-bar'"
            >
              <UIcon
                :name="isPlane1 ? 'i-simple-icons-github' : 'i-simple-icons-githubactions'"
                class="size-7"
                :class="isPlane1 ? 'text-chalk' : 'text-brand-ghactions'"
                aria-hidden="true"
              />
            </div>
            <div>
              <div class="text-[15px] font-bold text-chalk">
                {{ isPlane1 ? 'GitHub App' : 'GitHub Actions' }}
              </div>
              <div class="font-mono text-xs text-chalk/50 mt-0.5">
                {{ isPlane1 ? '0 YAML per repo' : 'pulld-exec.yml' }}
              </div>
            </div>
          </button>

          <!-- Track 1 -> 2 -->
          <div class="flex lg:flex-col items-center justify-center gap-2 lg:gap-1.5 lg:w-20 select-none" aria-hidden="true">
            <span class="font-mono text-[11px] text-chalk/50">{{ isPlane1 ? 'webhook' : 'OIDC' }}</span>
            <div class="hidden lg:flex relative items-center w-full h-5 justify-center overflow-hidden">
              <span class="w-full border-t border-white/18" />
              <span class="absolute left-0 size-2 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)] pulld-packet-right" />
              <UIcon name="i-lucide-chevron-right" class="absolute right-0 size-3.5 text-mint" />
            </div>
            <div class="flex lg:hidden relative flex-col items-center h-8 w-5 justify-center overflow-hidden">
              <span class="h-full border-l border-white/18" />
              <span class="absolute top-0 size-2 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)] pulld-packet-down" />
              <UIcon name="i-lucide-chevron-down" class="absolute bottom-0 size-3.5 text-mint" />
            </div>
          </div>

          <!-- 2. Cloudflare Relay -->
          <button
            type="button"
            role="tab"
            :aria-selected="activeHop === 2"
            class="flex flex-col items-center text-center gap-3.5 py-4 px-3 rounded-xl transition-all duration-300 cursor-pointer"
            :class="activeHop === 2 ? 'scale-[1.04]' : 'opacity-72 hover:opacity-100'"
            @click="selectHop(2)"
          >
            <div
              class="size-16 rounded-2xl border flex items-center justify-center transition-all duration-300"
              :class="activeHop === 2
                ? 'border-brand-cloudflare/70 bg-panel shadow-[0_0_32px_-6px_rgba(243,128,32,0.45)]'
                : 'border-brand-cloudflare/25 bg-bar'"
            >
              <UIcon name="i-simple-icons-cloudflare" class="size-7 text-brand-cloudflare" aria-hidden="true" />
            </div>
            <div>
              <div class="text-[15px] font-bold text-chalk">
                CF Relay
              </div>
              <div class="font-mono text-xs text-chalk/50 mt-0.5">
                {{ isPlane1 ? '0 host GH tokens' : '0 CI API keys' }}
              </div>
            </div>
          </button>

          <!-- Track 2 <- 3 (outbound WSS dialing from Your Machine) -->
          <div class="flex lg:flex-col items-center justify-center gap-2 lg:gap-1.5 lg:w-24 select-none" aria-hidden="true">
            <span class="font-mono text-[11px] font-semibold text-hazard whitespace-nowrap">outbound WSS</span>
            <div class="hidden lg:flex relative items-center w-full h-5 justify-center overflow-hidden">
              <span class="w-full border-t border-dashed border-hazard/60" />
              <span class="absolute left-0 size-2 rounded-full bg-hazard shadow-[0_0_10px_var(--color-hazard)] pulld-packet-left" />
              <UIcon name="i-lucide-chevron-left" class="absolute left-0 size-3.5 text-hazard" />
            </div>
            <div class="flex lg:hidden relative flex-col items-center h-8 w-5 justify-center overflow-hidden">
              <span class="h-full border-l border-dashed border-hazard/60" />
              <span class="absolute top-0 size-2 rounded-full bg-hazard shadow-[0_0_10px_var(--color-hazard)] pulld-packet-up" />
              <UIcon name="i-lucide-chevron-up" class="absolute top-0 size-3.5 text-hazard" />
            </div>
          </div>

          <!-- 3. Your Machine (dashed Hazard Yellow bwrap capsule around Pulldemon + live cycling CLI) -->
          <button
            type="button"
            role="tab"
            :aria-selected="activeHop === 3"
            class="flex flex-col items-center text-center gap-3.5 py-4 px-4 rounded-2xl border-2 border-dashed transition-all duration-300 cursor-pointer"
            :class="activeHop === 3
              ? 'border-hazard bg-panel/80 shadow-[0_0_40px_-10px_rgba(244,194,36,0.4)] scale-[1.03]'
              : 'border-hazard/45 bg-bar/50 hover:border-hazard'"
            @click="selectHop(3)"
          >
            <div class="flex items-center gap-3">
              <div class="size-12 rounded-xl border border-hazard/45 bg-hazard/12 flex items-center justify-center text-hazard">
                <PulldemonMark :size="24" />
              </div>
              <span class="font-mono text-xs text-chalk/35" aria-hidden="true">+</span>
              <div class="size-12 rounded-xl border border-white/14 bg-terminal flex items-center justify-center">
                <UIcon :name="activeCli.icon" class="size-6" :class="activeCli.color" aria-hidden="true" />
              </div>
            </div>
            <div>
              <div class="text-[15px] font-bold text-chalk">
                Your Machine
              </div>
              <div class="font-mono text-xs text-hazard mt-0.5">
                pulld start ({{ activeCli.name }})
              </div>
            </div>
          </button>

          <!-- Track 3 -> 4 -->
          <div class="flex lg:flex-col items-center justify-center gap-2 lg:gap-1.5 lg:w-20 select-none" aria-hidden="true">
            <span class="font-mono text-[11px] text-chalk/50">{{ isPlane1 ? 'findings' : 'verify' }}</span>
            <div class="hidden lg:flex relative items-center w-full h-5 justify-center overflow-hidden">
              <span class="w-full border-t border-white/18" />
              <span class="absolute left-0 size-2 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)] pulld-packet-right" />
              <UIcon name="i-lucide-chevron-right" class="absolute right-0 size-3.5 text-mint" />
            </div>
            <div class="flex lg:hidden relative flex-col items-center h-8 w-5 justify-center overflow-hidden">
              <span class="h-full border-l border-white/18" />
              <span class="absolute top-0 size-2 rounded-full bg-mint shadow-[0_0_10px_var(--color-mint)] pulld-packet-down" />
              <UIcon name="i-lucide-chevron-down" class="absolute bottom-0 size-3.5 text-mint" />
            </div>
          </div>

          <!-- 4. Outcome -->
          <button
            type="button"
            role="tab"
            :aria-selected="activeHop === 4"
            class="flex flex-col items-center text-center gap-3.5 py-4 px-3 rounded-xl transition-all duration-300 cursor-pointer"
            :class="activeHop === 4 ? 'scale-[1.04]' : 'opacity-72 hover:opacity-100'"
            @click="selectHop(4)"
          >
            <div
              class="size-16 rounded-2xl border flex items-center justify-center transition-all duration-300"
              :class="activeHop === 4
                ? 'border-mint/70 bg-panel shadow-[0_0_32px_-6px_rgba(91,228,168,0.4)]'
                : 'border-mint/25 bg-bar'"
            >
              <UIcon name="i-lucide-check-circle-2" class="size-7 text-mint" aria-hidden="true" />
            </div>
            <div>
              <div class="text-[15px] font-bold text-chalk">
                {{ isPlane1 ? 'PR Review' : 'PR Verified' }}
              </div>
              <div class="font-mono text-xs text-mint mt-0.5">
                {{ isPlane1 ? '0 Actions min' : 'exit 0 in bwrap' }}
              </div>
            </div>
          </button>
        </div>
      </div>

      <!-- Single hairline quickstart strip -->
      <div class="max-w-5xl mx-auto pulld-instrument grid lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-white/10 bg-panel">
        <div
          v-for="step in quickstartSteps"
          :key="step.id"
          class="p-5 flex flex-col justify-between gap-3.5"
        >
          <div class="space-y-1.5">
            <h3 class="text-[15px] font-bold text-chalk">
              {{ step.title }}
            </h3>
            <p class="text-sm leading-relaxed text-chalk/65">
              {{ step.detail }}
            </p>
          </div>

          <div class="rounded-lg border border-white/10 bg-terminal px-3 py-2 flex items-center justify-between gap-2">
            <div class="flex items-center gap-2 font-mono text-xs text-chalk min-w-0">
              <span class="text-mint font-bold select-none">$</span>
              <code class="truncate">{{ step.cmd }}</code>
            </div>
            <button
              type="button"
              class="shrink-0 min-h-9 px-2.5 rounded-md border font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="copiedId === step.id
                ? 'border-mint/50 bg-mint text-obsidian'
                : 'border-white/15 bg-white/[0.04] text-chalk/85 hover:border-white/35 hover:text-white'"
              @click="copyQuickstart(step)"
            >
              {{ copiedId === step.id ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
