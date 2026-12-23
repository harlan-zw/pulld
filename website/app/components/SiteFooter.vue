<script setup lang="ts">
import { discordUrl, footerLinks, repositoryUrl } from '~/site'
</script>

<template>
  <footer class="bg-obsidian text-chalk py-9">
    <div class="pulld-wrap flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
      <NuxtLink
        to="/"
        class="inline-flex items-center gap-2.5 min-h-11 font-extrabold text-[18px] tracking-[-0.04em]"
        aria-label="Pulldemon home"
      >
        <PulldemonMark :size="24" />
        <span>Pulldemon</span>
      </NuxtLink>
      <nav class="flex flex-wrap items-center gap-x-6 font-medium text-chalk/75" aria-label="Footer">
        <NuxtLink v-for="link in footerLinks" :key="link.to" :to="link.to" class="inline-flex items-center min-h-11 hover:text-white">
          {{ link.label }}
        </NuxtLink>
        <a :href="repositoryUrl" class="inline-flex items-center min-h-11 hover:text-white">GitHub</a>
        <a :href="discordUrl" class="inline-flex items-center min-h-11 hover:text-white">Discord</a>
      </nav>
    </div>
  </footer>
</template>
