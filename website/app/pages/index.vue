<script setup lang="ts">
import type { ProviderId } from './_HeroStage.vue'
import { ref } from 'vue'
import ClosingSection from './_ClosingSection.vue'
import HeroStage from './_HeroStage.vue'
import HowItWorksSection from './_HowItWorksSection.vue'
import PolicyWorkbench from './_PolicyWorkbench.vue'
import ProvidersSection from './_ProvidersSection.vue'
import RawSpecView from './_RawSpecView.vue'
import SandboxSection from './_SandboxSection.vue'

const isRaw = ref(false)
const activeProvider = ref<ProviderId>('claude')

function openRaw() {
  isRaw.value = true
  if (import.meta.client)
    window.scrollTo({ top: 0 })
}
</script>

<template>
  <RawSpecView v-if="isRaw" @exit="isRaw = false" />

  <div v-else class="min-h-screen bg-chalk text-ink">
    <HeroStage v-model:provider="activeProvider" @open-raw="openRaw" />

    <main>
      <HowItWorksSection />
      <SandboxSection />
      <PolicyWorkbench />
      <ProvidersSection :hero-provider="activeProvider" />
      <ClosingSection @open-raw="openRaw" />
    </main>
  </div>
</template>
