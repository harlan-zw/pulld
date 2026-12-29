<script setup lang="ts">
const { path } = defineProps<{ path: string }>()
const { data: page } = await useAsyncData(path, () => queryCollection('pages').path(path).first())
if (!page.value)
  throw createError({ status: 404, message: `Add website/content${path}.md or remove this page.` })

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
