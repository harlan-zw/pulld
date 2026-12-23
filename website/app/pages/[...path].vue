<script setup lang="ts">
const route = useRoute()
// The build copies `/not-found/` to `404.html`, which the host serves for every unknown address.
if (import.meta.server && route.path.replace(/\/$/, '') !== '/not-found')
  throw createError({ status: 404, message: 'Page not found' })
useSeoMeta({ title: 'Page not found', robots: 'noindex' })
</script>

<template>
  <PageNotFound />
</template>
