<script setup lang="ts">
import { docLinks } from '~/site'

useSeoMeta({
  title: 'Docs',
  description: 'Set up Pulldemon, review a pull request, and see where your code goes.',
})
defineOgImage('Page', { title: 'Docs' })

const { data: pages } = await useAsyncData('docs', () => queryCollection('docs').select('path', 'title', 'description').all())
const entries = computed(() => docLinks.map((link) => {
  const page = pages.value?.find(page => `${page.path}/` === link.to)
  if (!page)
    throw createError({ status: 500, message: `Add docs/${link.to.split('/')[2]}.md or remove its link.` })
  return { ...link, description: page.description }
}))
</script>

<template>
  <div class="pulld-wrap py-10 sm:py-16">
    <h1 class="pulld-section-h2">
      Docs
    </h1>
    <ul class="mt-8 max-w-3xl border-t border-ink/15">
      <li v-for="entry in entries" :key="entry.to" class="border-b border-ink/15">
        <NuxtLink :to="entry.to" class="group block py-5">
          <span class="text-xl font-extrabold tracking-tight group-hover:underline underline-offset-4">{{ entry.label }}</span>
          <span class="mt-1 block text-ink-muted">{{ entry.description }}</span>
        </NuxtLink>
      </li>
    </ul>
  </div>
</template>
