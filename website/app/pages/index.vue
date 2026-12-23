<script setup lang="ts">
import ClosingSection from './_ClosingSection.vue'
import CodeSection from './_CodeSection.vue'
import HeroStage from './_HeroStage.vue'
import KnowSection from './_KnowSection.vue'
import PriceSection from './_PriceSection.vue'
import QuestionsSection from './_QuestionsSection.vue'
import RealReview from './_RealReview.vue'
import TrySection from './_TrySection.vue'

definePageMeta({ layout: false })
useSeoMeta({
  title: 'Pulldemon: open source AI code review on your own machine',
  titleTemplate: '%s',
  ogTitle: 'The PR reviewer you own.',
  ogImage: 'https://pulld.dev/brand/github-social-preview.jpg',
  ogImageWidth: 1280,
  ogImageHeight: 640,
  twitterCard: 'summary_large_image',
})
useSchemaOrg([
  defineSoftwareApp({
    name: 'Pulldemon',
    applicationCategory: 'DeveloperApplication',
    operatingSystem: 'Linux, macOS',
    offers: { price: 0, priceCurrency: 'USD' },
  }),
])
</script>

<template>
  <div class="min-h-screen bg-chalk text-ink">
    <HeroStage />
    <main>
      <RealReview />
      <TrySection />
      <CodeSection />
      <KnowSection />
      <PriceSection />
      <QuestionsSection />
      <ClosingSection />
    </main>
    <SiteFooter />
  </div>
</template>
