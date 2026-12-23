<script setup lang="ts">
import { repositoryUrl } from '~/site'

// Copied from the public comment. Change nothing here except to replace the whole comment.
const comment = `${repositoryUrl}/pull/175#issuecomment-7739538920`
const commit = `${repositoryUrl}/blob/96dd35df3fecc37aba412dc9cda4d8b4307b0fc9`
const followUps = [
  { score: 'medium · 99%', title: 'Scrub credentials from signed review branding', file: 'review-format.ts:693', href: `${commit}/src/review-format.ts#L693` },
  { score: 'medium · 98%', title: 'Use the authenticated App login to match review comments', file: 'types.ts:172', href: `${commit}/src/publisher/types.ts#L172` },
  { score: 'medium · 96%', title: 'Migrate existing review summaries when switching Apps', file: 'pulld-review.yml:39', href: `${commit}/.github/workflows/pulld-review.yml#L39` },
  { score: 'medium · 95%', title: 'Route mentions using the dedicated review App settings', file: 'pulld-review.yml:37', href: `${commit}/.github/workflows/pulld-review.yml#L37` },
]
</script>

<template>
  <section id="examples" class="pulld-band-chalk scroll-mt-4" aria-labelledby="examples-heading">
    <div class="pulld-wrap grid grid-cols-[minmax(0,1fr)] items-center gap-9 lg:grid-cols-[minmax(0,5fr)_minmax(0,8fr)] lg:gap-16">
      <div class="space-y-4">
        <h2 id="examples-heading" class="pulld-section-h2">
          This is what your team sees.
        </h2>
        <p class="text-lg text-ink-muted">
          Pulldemon left this comment on one of our own pull requests. We fixed the problem before we merged.
        </p>
        <a :href="comment" class="inline-flex min-h-11 items-center gap-1.5 font-bold underline underline-offset-4 hover:text-vermilion-aa">
          Read it on GitHub
          <UIcon name="i-lucide-arrow-up-right" class="size-4" aria-hidden="true" />
        </a>
      </div>

      <figure class="flex items-start gap-3" aria-label="A real Pulldemon comment on pull request 175">
        <PulldemonMark variant="color" :size="40" class="mt-1 max-sm:hidden" />
        <div class="github-comment min-w-0 grow">
          <div class="flex items-center gap-2 border-b border-[#d1d9e0] bg-[#f6f8fa] px-4 py-2.5 text-sm text-[#59636e]">
            <strong class="whitespace-nowrap text-[#1f2328]">pulld-review</strong>
            <span class="whitespace-nowrap rounded-full border border-[#d1d9e0] px-1.5 text-xs leading-5">Bot</span>
            <span class="truncate">commented on 15 December</span>
          </div>
          <div class="space-y-4 px-4 py-4 text-[15px] leading-relaxed">
            <p>🟠 <strong>Blocked</strong> · 1 issue to fix before merge · V60</p>
            <ol class="list-decimal pl-7">
              <li>
                <strong>Keep the App signing key out of PR-controlled workflows</strong> <code>high · 96%</code><br>
                <a :href="`${commit}/.github/workflows/pulld-review.yml#L39`"><code>pulld-review.yml:39</code></a>
                · Fix: Store the signing key only in the trusted publisher and give PR workflows short-lived, repository-scoped credentials.
              </li>
            </ol>
            <details>
              <summary class="min-h-11 cursor-pointer content-center">
                <strong>4 follow-ups</strong> · none block merge
              </summary>
              <ul class="mt-1 list-disc space-y-2 pl-7">
                <li v-for="item in followUps" :key="item.title">
                  <code>{{ item.score }}</code> {{ item.title }} · <a :href="item.href"><code>{{ item.file }}</code></a>
                </li>
              </ul>
            </details>
          </div>
        </div>
      </figure>
    </div>
  </section>
</template>

<style scoped>
/* The colors of a comment on GitHub, not of this site. */
.github-comment {
  overflow: hidden;
  overflow-wrap: anywhere;
  border: 1px solid #d1d9e0;
  border-radius: 6px;
  background: #fff;
  color: #1f2328;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif;
  box-shadow: 0 24px 56px -28px rgba(17, 19, 22, 0.35);
}

.github-comment code {
  border-radius: 6px;
  background: #818b981f;
  padding: 0.2em 0.4em;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 85%;
}

.github-comment a {
  color: #0969da;
  text-decoration: underline;
}
</style>
