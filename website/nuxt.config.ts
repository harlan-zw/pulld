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
      title: 'Pulldemon | Self-hosted GitHub Actions PR daemon',
      meta: [
        {
          name: 'description',
          content: 'Run GitHub pull request reviews and monitors on your own machine with local claude, codex, or ollama. Plane 2 snapshot E2EE on relay.pulld.dev or self-host on Cloudflare Workers.',
        },
        { name: 'theme-color', content: '#F2EFE8' },
        { property: 'og:title', content: 'Pulldemon | Stop paying for PR bots.' },
        {
          property: 'og:description',
          content: 'Zero-API-key pull request daemon for GitHub. 60-second setup on relay.pulld.dev with X25519 E2EE, local web UI, execution lanes, and built-in monitors.',
        },
        { property: 'og:type', content: 'website' },
        { property: 'og:url', content: 'https://pulld.dev/' },
        { property: 'og:image', content: 'https://pulld.dev/brand/github-social-preview.jpg' },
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
