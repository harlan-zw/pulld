<script setup lang="ts">
import { computed, ref, watch } from 'vue'

type PresetKey = 'strict' | 'balanced' | 'frugal' | 'rapid'
type CheckStage = 'blocked' | 'verified'

const activePreset = ref<PresetKey>('balanced')
const checkStage = ref<CheckStage>('blocked')

interface PresetSpec {
  reviewers: string[]
  tier: string
  autoFix: boolean
  yaml: string
}

const presets: Record<PresetKey, PresetSpec> = {
  strict: {
    reviewers: ['correctness', 'security', 'regression'],
    tier: 'flagship',
    autoFix: false,
    yaml: `preset: strict
verify: pnpm check
autoMerge: false
reviewers:
  - correctness
  - security
  - regression`,
  },
  balanced: {
    reviewers: ['correctness', 'security'],
    tier: 'flagship on **/auth/**',
    autoFix: false,
    yaml: `preset: balanced
verify: pnpm check
reviewers:
  - correctness
  - security
mergeRisk:
  sensitivePaths: ['**/auth/**']
protectedPaths: ['deploy/**']`,
  },
  frugal: {
    reviewers: ['correctness'],
    tier: 'elevates on **/auth/**',
    autoFix: false,
    yaml: `preset: frugal
verify: pnpm check
reviewers:
  - correctness
# Forks and sensitive paths
# still elevate to flagship`,
  },
  rapid: {
    reviewers: ['correctness'],
    tier: 'fast + auto-repair',
    autoFix: true,
    yaml: `preset: rapid
verify: pnpm test
allowPushToPrBranch: true
autoRepair: true
reviewers:
  - correctness`,
  },
}

watch(activePreset, (next) => {
  checkStage.value = next === 'rapid' ? 'verified' : 'blocked'
})

const currentPreset = computed(() => presets[activePreset.value])
const isVerified = computed(() => checkStage.value === 'verified')
</script>

<template>
  <section id="policy" class="pulld-band-chalk border-t border-ink/12">
    <div class="pulld-wrap space-y-8">
      <!-- Header with live reacting unboxed devil -->
      <div class="flex items-end justify-between gap-6">
        <div class="max-w-2xl space-y-3">
          <h2 class="pulld-section-h2 text-ink">
            Pull requests cannot weaken their own rules.
          </h2>
          <p class="text-base sm:text-lg leading-relaxed text-ink/72">
            Reads <code class="font-mono text-[15px] font-semibold">.pulld.yaml</code> from the target base branch (for example, <code class="font-mono text-[15px]">main</code>). Verifies patches inside bwrap before posting.
          </p>
        </div>

        <div class="hidden md:block w-36 lg:w-44 -mb-3 shrink-0 select-none pointer-events-none" aria-hidden="true">
          <img
            :key="checkStage"
            :src="isVerified ? '/brand/state-verified-blend.webp' : '/brand/state-blocked-blend.webp'"
            alt=""
            width="428"
            height="358"
            loading="lazy"
            decoding="async"
            class="w-full h-auto block pulld-mascot-melt pulld-mascot-pop"
          >
        </div>
      </div>

      <!-- Contrast split: dark .pulld.yaml on left + crisp light GitHub PR check card on right -->
      <div class="grid lg:grid-cols-[0.94fr_1.06fr] gap-6 items-stretch">
        <!-- Left: Base-branch policy config -->
        <div class="pulld-instrument pulld-instrument-light-shadow text-chalk flex flex-col justify-between min-w-0">
          <div class="pulld-instrument-bar">
            <div class="flex items-center gap-2 font-mono text-[13px]">
              <UIcon name="i-lucide-lock" class="size-3.5 text-mint shrink-0" aria-hidden="true" />
              <span class="text-chalk font-semibold">.pulld.yaml</span>
              <span class="text-chalk/45">base: main</span>
            </div>

            <div
              class="grid grid-cols-4 sm:inline-flex w-full sm:w-auto rounded-md bg-white/[0.05] border border-white/10 p-0.5"
              role="tablist"
              aria-label="Repository policy presets"
            >
              <button
                v-for="key in (['strict', 'balanced', 'frugal', 'rapid'] as PresetKey[])"
                :key="key"
                type="button"
                role="tab"
                :aria-selected="activePreset === key"
                class="min-h-11 sm:min-h-8 px-2 sm:px-2.5 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors text-center"
                :class="activePreset === key
                  ? 'bg-chalk text-ink'
                  : 'text-chalk/65 hover:text-chalk'"
                @click="activePreset = key"
              >
                {{ key }}
              </button>
            </div>
          </div>

          <CodeBlock :code="currentPreset.yaml" lang="yaml" class="flex-1 !py-5" />
        </div>

        <!-- Right: Authentic Light GitHub PR Review Card (reacts live to preset + stage!) -->
        <div class="rounded-2xl bg-chalk-card border border-ink/15 shadow-sm overflow-hidden flex flex-col justify-between min-w-0">
          <div class="px-5 py-3.5 border-b border-ink/10 bg-white/70 flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-2.5 font-mono text-[13px] min-w-0">
              <UIcon name="i-simple-icons-github" class="size-4 text-ink shrink-0" aria-hidden="true" />
              <span class="font-bold text-ink truncate">src/auth/oidc.ts:42</span>
            </div>

            <div
              class="inline-flex rounded-md bg-ink/[0.06] border border-ink/12 p-0.5"
              role="tablist"
              aria-label="Pull request check state"
            >
              <button
                type="button"
                role="tab"
                :aria-selected="!isVerified"
                class="min-h-11 sm:min-h-8 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors inline-flex items-center gap-1.5"
                :class="!isVerified ? 'bg-ink text-chalk' : 'text-ink/65 hover:text-ink'"
                @click="checkStage = 'blocked'"
              >
                <span class="size-1.5 rounded-full bg-vermilion" aria-hidden="true" />
                Blocked
              </button>
              <button
                type="button"
                role="tab"
                :aria-selected="isVerified"
                class="min-h-11 sm:min-h-8 px-3 rounded-sm font-mono text-xs font-semibold cursor-pointer transition-colors inline-flex items-center gap-1.5"
                :class="isVerified ? 'bg-ink text-chalk' : 'text-ink/65 hover:text-ink'"
                @click="checkStage = 'verified'"
              >
                <span class="size-1.5 rounded-full bg-mint" aria-hidden="true" />
                Verified
              </button>
            </div>
          </div>

          <div class="p-5 space-y-4 flex-1 flex flex-col justify-center">
            <!-- Active reviewers from selected preset -->
            <div class="flex flex-wrap items-center gap-2 font-mono text-xs">
              <span
                v-for="role in currentPreset.reviewers"
                :key="role"
                class="px-2.5 py-1 rounded-md border border-ink/12 bg-white text-ink font-semibold"
              >
                {{ role }}
              </span>
              <span class="text-ink-muted ml-auto">{{ currentPreset.tier }}</span>
            </div>

            <!-- Dark inset rangi TypeScript diff -->
            <div class="font-mono text-[13px] leading-relaxed rounded-lg bg-terminal text-chalk border border-ink/15 overflow-x-auto py-2.5">
              <div class="px-4 py-0.5 flex gap-3 whitespace-pre">
                <span class="text-chalk/30 select-none w-5 text-right shrink-0">41</span>
                <span class="text-chalk/30 select-none shrink-0">&nbsp;</span>
                <CodeBlock inline lang="ts" code="const claims = await parseToken(header)" />
              </div>
              <div
                class="px-4 py-0.5 flex gap-3 whitespace-pre transition-colors"
                :class="isVerified ? 'opacity-40 line-through' : 'bg-vermilion/[0.18]'"
              >
                <span class="text-chalk/35 select-none w-5 text-right shrink-0">42</span>
                <span class="text-vermilion-soft select-none shrink-0">-</span>
                <CodeBlock inline lang="ts" code="return decodeJwt(token)" />
              </div>
              <div
                class="px-4 py-0.5 flex gap-3 whitespace-pre transition-colors"
                :class="isVerified ? 'bg-mint/[0.14]' : 'opacity-55'"
              >
                <span class="text-chalk/35 select-none w-5 text-right shrink-0">42</span>
                <span class="text-mint select-none shrink-0">+</span>
                <CodeBlock inline lang="ts" code="return verifyOidcClaims(token, { aud: 'pulld-relay', repo })" />
              </div>
            </div>

            <!-- Crisp check outcome row -->
            <div
              v-if="!isVerified"
              class="flex items-start gap-2.5 rounded-lg border border-vermilion-aa/25 bg-vermilion/[0.06] px-3.5 py-2.5 text-sm text-ink"
            >
              <UIcon name="i-lucide-x-circle" class="size-4.5 text-vermilion-aa shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                <strong class="font-mono text-[13px] text-vermilion-aa">security/oidc-audience</strong>
                Missing <code class="font-mono text-xs font-semibold">aud</code> check allows cross-repo token replay.
              </span>
            </div>

            <div
              v-else
              class="flex items-center justify-between gap-2.5 rounded-lg border border-ink/12 bg-white px-3.5 py-2.5 font-mono text-[13px] text-ink"
            >
              <span class="inline-flex items-center gap-2 font-semibold">
                <UIcon name="i-lucide-check-circle-2" class="size-4.5 text-brand-codex shrink-0" aria-hidden="true" />
                <span>{{ currentPreset.autoFix ? 'pnpm test' : 'pnpm check' }} exited 0</span>
              </span>
              <span class="text-ink-muted text-xs">verified in bwrap</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
