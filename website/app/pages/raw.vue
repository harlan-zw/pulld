<script setup lang="ts">
import RawSpecView from './_RawSpecView.vue'

definePageMeta({ layout: false })
defineOgImage('Page', { title: 'Plain specification' })
useHead({
  title: '/raw: plain specification',
  meta: [
    { name: 'description', content: 'Pulldemon commands for local reviews, encrypted GitHub Actions snapshots, self-hosting, monitors and optional attribution removal.' },
  ],
})
</script>

<template>
  <RawSpecView />
</template>
