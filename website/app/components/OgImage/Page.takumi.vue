<script setup lang="ts">
const { title } = defineProps<{ title: string }>()
</script>

<template>
  <div class="w-full h-full flex flex-col justify-between" style="background: #F4C224; color: #111316; padding: 64px 72px;">
    <div class="flex items-center" style="gap: 18px;">
      <img src="/brand/mark-mono.svg" alt="" width="64" height="64">
      <p style="font-family: 'Bricolage Grotesque'; font-weight: 800; font-size: 40px; letter-spacing: -1.5px; margin: 0;">
        Pulldemon
      </p>
    </div>
    <p style="font-family: 'Anton'; font-size: 118px; line-height: 1.04; letter-spacing: -1.5px; text-transform: uppercase; margin: 0; max-width: 1050px;">
      {{ title }}
    </p>
    <p style="font-family: 'Bricolage Grotesque'; font-weight: 700; font-size: 32px; margin: 0;">
      Open source AI code review, on your own machine
    </p>
  </div>
</template>
