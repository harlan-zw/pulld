<script setup lang="ts">
import type { SourceId } from '~/workflow-checker/sources'
import { SOURCES } from '~/workflow-checker/sources'
import PlainText from './_PlainText.vue'

type Mark = 'yes' | 'no' | 'unknown' | 'change' | 'broken'

const { topic, text, source, mark } = defineProps<{ topic: string, text: string, source: SourceId, mark: Mark }>()

const MARKS: Record<Mark, { icon: string, label: string, color: string }> = {
  yes: { icon: 'i-lucide-check', label: 'Fine', color: 'text-ink-muted' },
  no: { icon: 'i-lucide-minus', label: 'Does not happen', color: 'text-ink-muted' },
  unknown: { icon: 'i-lucide-circle-help', label: 'Not certain', color: 'text-ink-muted' },
  change: { icon: 'i-lucide-triangle-alert', label: 'Worth a look', color: 'text-vermilion-aa' },
  broken: { icon: 'i-lucide-octagon-x', label: 'Fix this', color: 'text-vermilion-aa' },
}
</script>

<template>
  <div class="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 border-b border-ink/15 py-4">
    <UIcon :name="MARKS[mark].icon" class="mt-0.5 size-5" :class="MARKS[mark].color" :aria-label="MARKS[mark].label" role="img" />
    <div>
      <dt class="font-extrabold tracking-tight">
        {{ topic }}
      </dt>
      <dd class="mt-1 leading-normal text-ink/85">
        <PlainText :text="text" />
        <a :href="SOURCES[source].href" class="mt-1 flex w-fit items-center gap-1 py-1 text-sm font-semibold text-ink-muted underline decoration-ink/30 underline-offset-4 hover:text-ink">
          {{ SOURCES[source].title }}
          <span class="sr-only">(source)</span>
        </a>
      </dd>
    </div>
  </div>
</template>
