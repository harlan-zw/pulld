<script setup lang="ts">
const questions = [
  { q: 'Does it work on private repos?', a: 'Yes. You review your own private pull request from your terminal with your own GitHub login. Pulldemon costs nothing.' },
  { q: 'Can it review every pull request by itself?', a: 'Yes, through GitHub Actions and your machine. Our relay accepts public repos on personal accounts. For private or company repos, you run your own relay.', link: { label: 'Connect GitHub', to: 'https://github.com/harlan-zw/pulld/blob/main/docs/guides/connect-github.md' } },
  { q: 'Can I use my Claude plan?', a: 'Yes, for changes that you made. Pulldemon runs the Claude Code that you installed, on the plan you already pay for. Your plan limits still apply.' },
  { q: 'Can I use my ChatGPT plan?', a: 'Yes, on Linux, for changes that you made and reviews that you start yourself. Pulldemon runs the Codex that you installed. Your plan limits still apply.', link: { label: 'Set up Codex', to: '/docs/first-review/#use-your-chatgpt-login' } },
  { q: 'Can a pull request change its own rules?', a: 'No. A review from your terminal reads your rules from the branch you merge into, not from the pull request.' },
  { q: 'What happens when my AI provider reaches its limit?', a: 'The review stops and tells you. Wait for the reset, or choose another model.' },
  { q: 'Who makes this?', a: 'Harlan Wilton, who also makes Nuxt SEO and Unlighthouse. Pulldemon is open source, under the MIT license.', link: { label: 'harlanzw.com', to: 'https://harlanzw.com' } },
]
</script>

<template>
  <section class="pulld-band-chalk !pb-0" aria-labelledby="questions-heading">
    <div class="pulld-wrap grid gap-8 lg:grid-cols-[minmax(0,5fr)_minmax(0,8fr)] lg:gap-16">
      <h2 id="questions-heading" class="pulld-section-h2">
        Questions
      </h2>
      <div class="divide-y divide-ink/15 border-y border-ink/15">
        <details v-for="item in questions" :key="item.q" class="group">
          <summary class="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-4 text-lg font-bold hover:text-vermilion-aa [&::-webkit-details-marker]:hidden">
            {{ item.q }}
            <UIcon name="i-lucide-plus" class="size-5 shrink-0 transition-transform group-open:rotate-45" aria-hidden="true" />
          </summary>
          <p class="max-w-2xl pb-5 text-ink-muted">
            {{ item.a }}
            <NuxtLink v-if="item.link" :to="item.link.to" class="font-bold text-ink underline underline-offset-4 hover:text-vermilion-aa">{{ item.link.label }}</NuxtLink>
          </p>
        </details>
      </div>
    </div>
  </section>
</template>
