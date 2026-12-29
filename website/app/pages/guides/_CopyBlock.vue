<script setup lang="ts">
import { useClipboard } from '@vueuse/core'

const { code, label, isExample = false } = defineProps<{
  code: string
  label: string
  /** The lines are only to compare with, so there is nothing to copy. */
  isExample?: boolean
}>()
const { copy, copied } = useClipboard({ legacy: true })
const failed = ref(false)

/** The page leaves out the indent that all lines share. A copy keeps it, because the file needs it. */
const shown = computed(() => {
  const indent = Math.min(...code.split('\n').filter(Boolean).map(line => line.search(/\S/)))
  return code.split('\n').map(line => line.slice(indent)).join('\n')
})

async function copyCode() {
  try {
    await copy(`${code}\n`)
  }
  catch {
    failed.value = true
  }
}
</script>

<template>
  <div class="pulld-instrument">
    <div class="pulld-instrument-bar flex-nowrap! py-2!">
      <span class="text-sm text-chalk/75">{{ label }}</span>
      <button
        v-if="!isExample"
        type="button"
        class="min-h-11 shrink-0 cursor-pointer rounded-full bg-mint px-5 text-sm font-bold text-obsidian transition-colors hover:bg-mint-hover"
        @click="copyCode"
      >
        <span aria-live="polite">{{ failed ? 'Select and copy by hand' : copied ? 'Copied' : 'Copy' }}</span>
      </button>
    </div>
    <CodeBlock :code="shown" lang="yaml" class="rounded-none! max-sm:wrap-anywhere max-sm:whitespace-pre-wrap" tabindex="0" :aria-label="label" />
  </div>
</template>
