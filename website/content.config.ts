import { defineCollection, defineContentConfig } from '@nuxt/content'

export default defineContentConfig({
  collections: {
    // GitHub and the site read the same files, so `docs/*.md` needs no front matter.
    docs: defineCollection({
      type: 'page',
      source: { cwd: new URL('../docs', import.meta.url).pathname, include: '*.md', prefix: '/docs' },
    }),
    pages: defineCollection({ type: 'page', source: '*.md' }),
  },
})
