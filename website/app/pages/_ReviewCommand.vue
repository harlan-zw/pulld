<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { reviewCommand } from '~/quickstart'

const { text = reviewCommand, prompt = false } = defineProps<{ text?: string, prompt?: boolean }>()
const { copy, copied } = useClipboard({ legacy: true })
const failed = ref(false)

async function copyText() {
  try {
    await copy(text)
  }
  catch {
    failed.value = true
  }
}
</script>

<template>
  <div class="pulld-cli-dock" :class="{ 'w-full justify-between rounded-xl py-3': text !== reviewCommand }">
    <span v-if="!prompt" class="font-mono text-sm font-bold text-mint select-none" aria-hidden="true">$</span>
    <component
      :is="prompt ? 'span' : 'code'"
      class="min-w-0 text-chalk select-all wrap-anywhere"
      :class="prompt ? 'text-base leading-snug' : 'font-mono text-sm'"
    >{{ text }}</component>
    <button
      v-if="!failed"
      type="button"
      :aria-label="prompt ? 'Copy prompt' : 'Copy command'"
      class="min-h-11 shrink-0 px-4 rounded-full bg-mint text-obsidian font-mono text-sm font-bold hover:bg-mint-hover cursor-pointer transition-colors"
      @click="copyText"
    >
      <span aria-live="polite">{{ copied ? 'Copied' : 'Copy' }}</span>
    </button>
    <span v-else role="status" class="text-sm text-hazard">Select and copy manually</span>
  </div>
</template>
