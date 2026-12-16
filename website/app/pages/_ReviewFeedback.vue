<script setup lang="ts">
const outcomes = [
  { id: 'reviewed', label: 'Got a review' },
  { id: 'preview', label: 'Chat preview only' },
  { id: 'blocked', label: 'Setup blocked me' },
] as const

type Outcome = (typeof outcomes)[number]['id']
type Feedback = { status: 'idle' | 'sending' | 'failed' } | { status: 'received', tip: string }
const feedback = ref<Feedback>({ status: 'idle' })

async function share(outcome: Outcome) {
  if (feedback.value.status === 'sending' || feedback.value.status === 'received')
    return
  feedback.value = { status: 'sending' }
  try {
    // Count requests for each tip in aggregate Cloudflare traffic reports.
    const tip = await $fetch<string>(`/first-review/${outcome}.txt`, {
      responseType: 'text',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      retry: 0,
      timeout: 5000,
    })
    feedback.value = { status: 'received', tip }
  }
  catch {
    feedback.value = { status: 'failed' }
  }
}
</script>

<template>
  <details>
    <summary class="min-h-11 py-2.5 font-bold cursor-pointer hover:text-vermilion-aa">
      How did your first review go?
    </summary>
    <template v-if="feedback.status !== 'received'">
      <p class="text-sm text-ink-muted">
        Share a result to get a tip. We count choices on pulld.dev. No code or repository details leave this page.
      </p>
      <div class="flex flex-wrap gap-2 mt-3">
        <button
          v-for="outcome in outcomes"
          :key="outcome.id"
          type="button"
          :disabled="feedback.status === 'sending'"
          class="min-h-11 px-3 text-sm font-bold rounded-full border border-ink/30 cursor-pointer hover:bg-hazard disabled:opacity-60"
          @click="share(outcome.id)"
        >
          {{ outcome.label }}
        </button>
      </div>
    </template>
    <p role="status" class="text-base text-ink-muted">
      <template v-if="feedback.status === 'received'">Thanks! {{ feedback.tip }}</template>
      <template v-else-if="feedback.status === 'failed'">Couldn’t load the tip. Try again.</template>
      <template v-else-if="feedback.status === 'sending'">Loading your tip…</template>
    </p>
  </details>
</template>
