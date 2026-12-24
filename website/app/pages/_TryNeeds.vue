<script setup lang="ts">
const { needs, guide } = defineProps<{
  needs: readonly string[]
  guide: { readonly label: string, readonly to: string }
}>()
</script>

<template>
  <div class="space-y-3">
    <h3 class="text-xl font-extrabold tracking-tight">
      You need
    </h3>
    <ul class="list-disc space-y-1.5 pl-5 text-chalk/80 marker:text-hazard">
      <li v-for="need in needs" :key="need">
        {{ need }}
      </li>
    </ul>
    <NuxtLink :to="guide.to" class="inline-flex min-h-11 items-center gap-1.5 font-bold underline underline-offset-4 hover:text-hazard">
      {{ guide.label }}
      <UIcon name="i-lucide-arrow-right" class="size-4" aria-hidden="true" />
    </NuxtLink>
  </div>
</template>
