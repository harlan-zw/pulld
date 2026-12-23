import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineNuxtConfig } from 'nuxt/config'

export default defineNuxtConfig({
  modules: [
    '@nuxt/ui',
    '@nuxtjs/seo',
    '@nuxt/content',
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

  site: {
    url: 'https://pulld.dev',
    name: 'Pulldemon',
    description: 'Open source AI code review for GitHub pull requests, on your own machine. MIT licensed, and free on private repos.',
    // The host serves `docs/index.html` at `/docs/` and redirects `/docs`.
    trailingSlash: true,
  },

  app: {
    head: {
      htmlAttrs: { lang: 'en' },
      templateParams: { separator: '|' },
      meta: [{ name: 'theme-color', content: '#F2EFE8' }],
      link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    },
  },

  ui: { prose: false, content: false },

  content: {
    experimental: { sqliteConnector: 'native' },
    renderer: { anchorLinks: false },
    build: { markdown: { highlight: { theme: 'github-dark-default', langs: ['bash', 'yaml', 'json', 'ts'] } } },
  },

  ogImage: { zeroRuntime: true },

  // Browsers keep one static build. There is no server to answer for older chunks.
  skewProtection: { enabled: false },

  routeRules: {
    '/not-found': { robots: false },
  },

  hooks: {
    // The host answers an unknown address with `404.html`.
    'nitro:init': (nitro) => {
      nitro.hooks.hook('prerender:done', async () => {
        const { publicDir } = nitro.options.output
        const html = await readFile(join(publicDir, 'not-found/index.html'), 'utf8')
        await writeFile(join(publicDir, '404.html'), html.replace(/<link rel="canonical"[^>]*>/, ''))
        await Promise.all(['not-found', 'not-found.md'].map(path => rm(join(publicDir, path), { recursive: true, force: true })))
      })
    },
  },

  nitro: {
    prerender: {
      crawlLinks: true,
      failOnError: true,
      routes: ['/', '/raw', '/not-found'],
    },
  },
})
