<script setup lang="ts">
import { repositoryUrl } from '~/site'

const { href = '' } = defineProps<{ href?: string }>()

// The same file must work on GitHub, so its links point at files.
const to = computed(() => {
  const page = href.match(/^(?:\.\/)?([\w-]+)\.md(#.*)?$/)
  if (page)
    return `/docs/${page[1]}/${page[2] ?? ''}`
  if (/^(?:[a-z]+:|#|\/)/.test(href))
    return href
  return new URL(href, `${repositoryUrl}/blob/main/docs/`).href
})
</script>

<template>
  <NuxtLink :to="to">
    <slot />
  </NuxtLink>
</template>
