<script setup lang="ts">
import type { SourceId } from '~/workflow-checker/facts'
import { SOURCES } from '~/workflow-checker/facts'

type Mark = 'yes' | 'no' | 'perhaps' | 'problem'

const { topic, text, source, mark } = defineProps<{ topic: string, text: string, source: SourceId, mark: Mark }>()

const MARKS: Record<Mark, { icon: string, color: string }> = {
  yes: { icon: 'i-lucide-check', color: 'text-ink-muted' },
  no: { icon: 'i-lucide-minus', color: 'text-ink-muted' },
  perhaps: { icon: 'i-lucide-circle-help', color: 'text-ink-muted' },
  problem: { icon: 'i-lucide-triangle-alert', color: 'text-vermilion-aa' },
}
</script>

<template>
  <div class="border-b border-ink/15 py-4 pl-9">
    <dt class="relative font-extrabold tracking-tight">
      <UIcon :name="MARKS[mark].icon" class="absolute top-0.5 -left-9 size-5" :class="MARKS[mark].color" aria-hidden="true" />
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
</template>
