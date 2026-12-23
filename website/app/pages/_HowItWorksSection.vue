<script setup lang="ts">
import { useClipboard, useIntervalFn } from '@vueuse/core'
import { computed, ref } from 'vue'
import { automaticReviewSteps, selfHostCommand } from '~/quickstart'

type HopId = 1 | 2 | 3 | 4
type PlaneId = 'plane1' | 'plane2'

const activePlane = ref<PlaneId>('plane2')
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

const { copy, copied, text } = useClipboard({ legacy: true })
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
            Install your own GitHub App to receive reviews without workflow files. Your relay can read webhook diffs.
          </template>
          <template v-else>
            GitHub Actions encrypts repository snapshots with your public key. The relay forwards them to your daemon for review.
            On the public relay, use a personal public repository. Review-only setup skips forks.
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
              GitHub App
            </button>
            <button
              type="button"
              role="tab"
              :aria-selected="!isPlane1"
              class="min-h-11 sm:min-h-9 px-3.5 rounded-md font-mono text-xs font-semibold cursor-pointer transition-colors"
              :class="!isPlane1 ? 'bg-chalk text-ink' : 'text-chalk/70 hover:text-chalk'"
              @click="activePlane = 'plane2'"
            >
              GitHub Actions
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
                {{ isPlane1 ? '0 YAML per repo' : 'OIDC + E2EE seal' }}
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
                {{ isPlane1 ? 'Self-hosted' : 'Encrypted snapshot' }}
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
            <span class="font-mono text-[11px] text-chalk/50">findings</span>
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
                PR review
              </div>
              <div class="font-mono text-xs text-mint mt-0.5">
                {{ isPlane1 ? '0 Actions min' : 'Review summary' }}
              </div>
            </div>
          </button>
        </div>
      </div>

      <div v-if="!isPlane1" class="max-w-5xl mx-auto pulld-instrument">
        <ol class="divide-y divide-chalk/10">
          <li
            v-for="(step, index) in automaticReviewSteps"
            :key="step.title"
            class="p-5 sm:p-6 grid lg:grid-cols-2 gap-4 items-center"
          >
            <div class="space-y-1.5">
              <h3 class="font-bold text-chalk">
                {{ index + 1 }}. {{ step.title }}
              </h3>
              <p class="text-base leading-relaxed text-chalk/75">
                {{ step.detail }}
              </p>
            </div>
            <div class="rounded-lg border border-chalk/10 bg-terminal px-3 py-2 flex flex-wrap items-center justify-between gap-3">
              <code class="flex-1 min-w-0 font-mono text-sm whitespace-pre-wrap wrap-anywhere">{{ step.command }}</code>
              <button
                type="button"
                class="shrink-0 min-h-11 px-3 rounded-md border border-chalk/20 font-mono text-sm font-semibold cursor-pointer hover:border-mint hover:text-mint transition-colors"
                :aria-label="'Copy ' + step.title"
                @click="copy(step.command)"
              >
                {{ copied && text === step.command ? 'Copied' : 'Copy' }}
              </button>
            </div>
          </li>
        </ol>
        <p class="bg-bar p-5 sm:p-6 border-t border-chalk/10 text-chalk/80">
          To apply the plan, remove <code class="font-mono text-sm">--dry-run</code>. Pulldemon sets two repository variables and writes one workflow.
          Review and commit the file. Open a pull request from the same repository to test it.
        </p>
      </div>
      <div v-else class="max-w-5xl mx-auto pulld-instrument p-5 sm:p-6 space-y-3">
        <h3 class="font-bold">Self-host from a clone of harlan-zw/pulld</h3>
        <code class="block font-mono text-sm wrap-anywhere">{{ selfHostCommand }}</code>
        <a
          class="inline-flex items-center min-h-11 font-bold underline underline-offset-4 hover:text-mint"
          href="https://github.com/harlan-zw/pulld/blob/main/docs/guides/self-host.md#private-github-app-plane-1"
        >
          Set up your GitHub App
        </a>
      </div>
    </div>
  </section>
</template>
