<script setup lang="ts">
import { useClipboard } from '@vueuse/core'
import { reviewCommand } from '~/quickstart'

const { copy, copied } = useClipboard({ source: reviewCommand, legacy: true })
</script>

<template>
  <div class="pulld-cli-dock">
    <span class="font-mono text-sm font-bold text-mint select-none" aria-hidden="true">$</span>
    <code class="font-mono text-sm text-chalk">{{ reviewCommand }}</code>
    <button
      type="button"
      class="min-h-11 px-4 rounded-full bg-mint text-obsidian font-mono text-sm font-bold hover:bg-mint-hover cursor-pointer transition-colors"
      aria-live="polite"
      @click="copy()"
    >
      {{ copied ? 'Copied' : 'Copy' }}
    </button>
  </div>
</template>
