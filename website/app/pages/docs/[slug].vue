<script setup lang="ts">
import { docLinks, repositoryUrl } from '~/site'
import ReviewFeedback from './_ReviewFeedback.vue'

const slug = useRoute('docs-slug').params.slug
const path = `/docs/${slug}`
const { data: page } = await useAsyncData(path, () => queryCollection('docs').path(path).first())
if (!page.value)
  throw createError({ status: 404, message: 'Page not found' })

useSeoMeta({ title: page.value.title, description: page.value.description })
defineOgImage('Page', { title: page.value.title })

const index = docLinks.findIndex(link => link.to === `${path}/`)
const next = docLinks[index + 1]
</script>

<template>
  <div class="pulld-wrap grid gap-x-16 py-6 lg:grid-cols-[13rem_minmax(0,44rem)] lg:py-14">
    <nav class="hidden lg:block" aria-label="Docs">
      <ul class="sticky top-8 space-y-1">
        <li v-for="link in docLinks" :key="link.to">
          <NuxtLink
            :to="link.to"
            class="flex min-h-11 items-center font-semibold text-ink-muted hover:text-ink aria-[current=page]:text-ink aria-[current=page]:underline decoration-hazard decoration-4 underline-offset-6"
          >
            {{ link.label }}
          </NuxtLink>
        </li>
      </ul>
    </nav>
    <div class="min-w-0">
      <NuxtLink to="/docs/" class="mb-3 inline-flex min-h-11 items-center gap-1.5 font-semibold text-ink-muted lg:hidden">
        <UIcon name="i-lucide-arrow-left" class="size-4" aria-hidden="true" />
        All docs
      </NuxtLink>
      <article class="pulld-prose">
        <ContentRenderer v-if="page" :value="page" />
      </article>
      <ReviewFeedback v-if="slug === 'first-review'" class="mt-8" />
      <div class="mt-12 flex flex-wrap items-center justify-between gap-4 border-t border-ink/15 pt-5">
        <NuxtLink v-if="next" :to="next.to" class="pulld-pill-ink">
          {{ next.label }}
          <UIcon name="i-lucide-arrow-right" class="size-4" aria-hidden="true" />
        </NuxtLink>
        <a :href="`${repositoryUrl}/edit/main/docs/${slug}.md`" class="inline-flex min-h-11 items-center font-semibold underline underline-offset-4">Edit this page</a>
      </div>
    </div>
  </div>
</template>
