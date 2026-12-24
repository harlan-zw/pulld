import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { defineNuxtConfig } from 'nuxt/config'
import { docLinks } from './app/site'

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

  // GitHub's parser imports a JSON file without saying so, which Node does not accept.
  build: { transpile: ['@actions/workflow-parser', '@actions/expressions'] },

  // Every icon ships with the site. The browser never asks another server for one.
  icon: { fallbackToApi: false, clientBundle: { scan: true } },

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

  aiReady: { sitemapMd: false },

  hooks: {
    // An unknown docs address belongs to the not-found page.
    'pages:extend': (pages) => {
      const page = pages.find(page => page.name === 'docs-slug')
      if (page)
        page.path = `/docs/:slug(${docLinks.map(link => link.to.split('/')[2]).join('|')})`
    },
    // GitHub and the site read the same docs, so a link in them points at a file.
    'content:file:beforeParse': ({ file, collection }) => {
      if (collection.name !== 'docs')
        return
      file.body = file.body.replace(/\]\((?![a-z]+:|[#/])([^)#]+)/g, (_link: string, path: string) => {
        const page = /^([\w-]+)\.md$/.exec(path)
        return `](${page ? `/docs/${page[1]}/` : new URL(path, 'https://github.com/harlan-zw/pulld/blob/main/docs/').href}`
      })
    },
    // The host answers an unknown address with `404.html`.
    'nitro:init': (nitro) => {
      nitro.hooks.hook('prerender:done', async () => {
        const { publicDir } = nitro.options.output
        const html = await readFile(join(publicDir, 'not-found/index.html'), 'utf8')
        await writeFile(join(publicDir, '404.html'), html
          .replace(/<link rel="(?:canonical|alternate|preload)"[^>]*not-found[^>]*>/g, '')
          // Without this path, the page keeps the address that the person typed.
          .replace(/(<script[^>]*id="__NUXT_DATA__"[^>]*>)(.*?)(<\/script>)/s, (_script, open: string, data: string, close: string) => {
            const payload = JSON.parse(data)
            const state = payload.find((entry: unknown) => typeof entry === 'object' && entry !== null && 'path' in entry)
            delete state.path
            return `${open.replace(/ data-src="[^"]*"/, '')}${JSON.stringify(payload)}${close}`
          }))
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
