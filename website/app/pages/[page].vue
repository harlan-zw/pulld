<script setup lang="ts">
const path = `/${useRoute('page').params.page}`
const { data: page } = await useAsyncData(path, () => queryCollection('pages').path(path).first())
if (!page.value)
  throw createError({ status: 404, message: 'Page not found' })

useSeoMeta({ title: page.value.title, description: page.value.description })
defineOgImage('Page', { title: page.value.title })
</script>

<template>
  <div class="pulld-wrap py-8 lg:py-14">
    <article class="pulld-prose max-w-[44rem]">
      <ContentRenderer v-if="page" :value="page" />
    </article>
  </div>
</template>
