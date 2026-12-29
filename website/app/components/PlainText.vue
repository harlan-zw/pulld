<script setup lang="ts">
const { text } = defineProps<{ text: string }>()

const parts = computed(() => text.split('`').map((part, index) => ({ part, isCode: index % 2 === 1 })))
</script>

<template>
  <span><template v-for="({ part, isCode }, index) in parts" :key="index"><code v-if="isCode" class="rounded-[5px] bg-ink/8 px-1.5 py-0.5 font-mono text-[0.86em] wrap-anywhere">{{ part }}</code><template v-else>{{ part }}</template></template></span>
</template>
