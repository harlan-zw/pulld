<script setup lang="ts">
const route = useRoute()
// The host redirects `/raw` to `/raw/`, so the canonical URL ends with a slash.
const pageUrl = computed(() => `https://pulld.dev${route.path.replace(/\/*$/, '/')}`)

useHead({
  link: [{ rel: 'canonical', href: pageUrl }],
  meta: [{ property: 'og:url', content: pageUrl }],
})
</script>

<template>
  <UApp>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
