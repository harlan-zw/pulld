<script setup lang="ts">
import type { ProviderId } from './_HeroStage.vue'
import { ref } from 'vue'
import ClosingSection from './_ClosingSection.vue'
import HeroStage from './_HeroStage.vue'
import HowItWorksSection from './_HowItWorksSection.vue'
import PolicyWorkbench from './_PolicyWorkbench.vue'
import ProvidersSection from './_ProvidersSection.vue'
import SandboxSection from './_SandboxSection.vue'

const activeProvider = ref<ProviderId>('claude')
</script>

<template>
  <div class="min-h-screen bg-chalk text-ink">
    <HeroStage v-model:provider="activeProvider" />

    <main>
      <HowItWorksSection />
      <SandboxSection />
      <PolicyWorkbench />
      <ProvidersSection :hero-provider="activeProvider" />
      <ClosingSection />
    </main>
  </div>
</template>
