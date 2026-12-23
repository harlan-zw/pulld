<script setup lang="ts">
import type { Correction } from '~/workflow-checker/check'
import { useClipboard } from '@vueuse/core'
import PlainText from './_PlainText.vue'

const { correction, original } = defineProps<{ correction: Correction, original: string }>()

const { copy, copied } = useClipboard({ legacy: true })
const failed = ref(false)

const lines = computed(() => {
  const before = original.split('\n')
  let at = 0
  return correction.text.trimEnd().split('\n').map((text) => {
    const found = before.indexOf(text, at)
    if (found !== -1)
      at = found + 1
    return { text, isNew: found === -1 }
  })
})

async function copyFile() {
  try {
    await copy(correction.text)
  }
  catch {
    failed.value = true
  }
}
</script>

<template>
  <div>
    <ul class="list-disc space-y-1.5 pl-5 leading-normal marker:text-ink-muted">
      <li v-for="change in correction.changes" :key="change">
        <PlainText :text="change" />
      </li>
    </ul>
    <div class="pulld-instrument mt-5">
      <div class="pulld-instrument-bar text-chalk">
        <span class="flex items-center gap-2 text-sm text-chalk/75"><span class="size-3 rounded-sm bg-mint" aria-hidden="true" />Changed lines</span>
        <button
          type="button"
          class="min-h-11 cursor-pointer rounded-full bg-mint px-5 text-sm font-bold text-obsidian transition-colors hover:bg-mint-hover"
          @click="copyFile"
        >
          <span aria-live="polite">{{ failed ? 'Select and copy by hand' : copied ? 'Copied' : 'Copy file' }}</span>
        </button>
      </div>
      <!-- eslint-disable-next-line vuejs-accessibility/no-noninteractive-tabindex -->
      <pre class="pulld-term max-h-[34rem] px-0!" tabindex="0" aria-label="Corrected workflow file"><code class="block w-max min-w-full"><span
        v-for="(line, index) in lines"
        :key="index"
        class="block border-l-4 px-4 sm:px-5"
        :class="line.isNew ? 'border-mint bg-mint/12 text-chalk' : 'border-transparent'"
      >{{ line.text || ' ' }}</span></code></pre>
    </div>
  </div>
</template>
