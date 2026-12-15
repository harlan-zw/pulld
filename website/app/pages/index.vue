<script setup lang="ts">
import ClosingSection from './_ClosingSection.vue'
import CompareSection from './_CompareSection.vue'
import FirstReview from './_FirstReview.vue'
import HeroStage from './_HeroStage.vue'
import HowItWorksSection from './_HowItWorksSection.vue'
import LicenseSection from './_LicenseSection.vue'
import PolicyWorkbench from './_PolicyWorkbench.vue'
import ProvidersSection from './_ProvidersSection.vue'
import SandboxSection from './_SandboxSection.vue'
</script>

<template>
  <div class="min-h-screen bg-chalk text-ink">
    <HeroStage />

    <main>
      <FirstReview />
      <HowItWorksSection />
      <SandboxSection />
      <PolicyWorkbench />
      <ProvidersSection />
      <CompareSection />
      <LicenseSection />
      <ClosingSection />
    </main>
  </div>
</template>
