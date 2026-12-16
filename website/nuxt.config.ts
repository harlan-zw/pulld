import { defineNuxtConfig } from 'nuxt/config'

export default defineNuxtConfig({
  modules: [
    '@nuxt/ui',
    '@nuxt/fonts',
    '@nuxt/icon',
    '@vueuse/nuxt',
  ],

  compatibilityDate: '2026-10-04',

  devtools: { enabled: false },

  ignore: ['**/_*.vue'],

  css: ['~/assets/css/main.css'],

  colorMode: {
    preference: 'light',
    fallback: 'light',
  },

  fonts: {
    families: [
      { name: 'Anton', provider: 'google', weights: [400] },
      { name: 'Bricolage Grotesque', provider: 'google', weights: [400, 500, 600, 700, 800] },
      { name: 'JetBrains Mono', provider: 'google', weights: [400, 500, 600, 700] },
    ],
  },

  app: {
    head: {
      htmlAttrs: { lang: 'en' },
      title: 'Pulld | Local code review and GitHub PR reviews',
      meta: [
        {
          name: 'description',
          content: 'Review changes in your terminal with your own agent provider. Connect GitHub for automatic pull request reviews and optional monitors.',
        },
        { name: 'theme-color', content: '#F2EFE8' },
        { property: 'og:title', content: 'Pulld | Stop paying for PR bots.' },
        {
          property: 'og:description',
          content: 'See a real finding and fix. Try a review in your terminal before connecting GitHub.',
        },
        { property: 'og:type', content: 'website' },
        { property: 'og:site_name', content: 'Pulld' },
        { property: 'og:url', content: 'https://pulld.dev/' },
        { property: 'og:image', content: 'https://pulld.dev/brand/hero-stage.webp' },
        { property: 'og:image:width', content: '1344' },
        { property: 'og:image:height', content: '756' },
        { property: 'og:image:alt', content: 'The yellow Pulld mascot in a clear capsule beside a tabletop dispenser.' },
      ],
      link: [
        { rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' },
        { rel: 'canonical', href: 'https://pulld.dev/' },
      ],
    },
  },

  nitro: {
    prerender: {
      crawlLinks: true,
      failOnError: true,
      routes: ['/', '/raw'],
    },
  },
})
