<script setup lang="ts">
import RawSpecView from './_RawSpecView.vue'

const title = 'Pulld /raw | Plain specification'
const description = 'Pulld commands for local reviews, encrypted GitHub Actions snapshots, self-hosting, monitors and optional attribution removal.'
const url = 'https://pulld.dev/raw'

useHead({
  title,
  meta: [
    { name: 'description', content: description },
    { property: 'og:title', content: title },
    { property: 'og:description', content: description },
    { property: 'og:url', content: url },
  ],
  link: [{ rel: 'canonical', href: url }],
})
</script>

<template>
  <RawSpecView />
</template>
