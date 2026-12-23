<script setup lang="ts">
import type { NuxtError } from '#app'

const { error } = defineProps<{ error: NuxtError }>()
const missing = error.status === 404
useSeoMeta({ title: missing ? 'Page not found' : 'Something broke', robots: 'noindex' })
</script>

<template>
  <NuxtLayout name="default">
    <PageNotFound v-if="missing" />
    <div v-else class="pulld-wrap py-20 space-y-5">
      <h1 class="pulld-section-h2">
        Something broke.
      </h1>
      <p>Reload the page. If it breaks again, tell us on GitHub.</p>
      <NuxtLink to="/" class="pulld-pill-ink">
        Go to the home page
      </NuxtLink>
    </div>
  </NuxtLayout>
</template>
