<script setup lang="ts">
import { repositoryUrl } from '~/site'
</script>

<template>
  <!-- Shortened from test/fixtures/left/answers/stream-boundary.opus.md. Keep the words of the real answer. That answer says Gone where the command now says Fixed. -->
  <figure class="space-y-4">
    <div class="space-y-3 rounded-xl border border-chalk/20 bg-panel p-5 leading-relaxed">
      <p>
        <strong>4 still there, 1 fixed</strong> ·
        <a href="https://github.com/unjs/unhead/pull/1146" class="underline underline-offset-4 hover:text-hazard">unjs/unhead#1146</a>
        at an earlier commit, <code class="font-mono text-sm">23e965e</code>
      </p>
      <p class="font-bold text-hazard">
        Still there
      </p>
      <p>
        <code class="font-mono text-sm">patchBoundary.ts:2</code>
        A comment that ends with <code class="font-mono text-sm">--!&gt;</code> is never seen as closed. Every later patch waits.
      </p>
      <p class="font-bold text-mint">
        Fixed
      </p>
      <p>
        <code class="font-mono text-sm">patchBoundary.ts:23</code>
        A large split script no longer blocks later updates. The size cap is removed.
      </p>
    </div>
    <figcaption class="text-chalk/75">
      A real answer, shortened to two of the five problems and with today's headings.
      We tested it on <a :href="`${repositoryUrl}/blob/main/test/fixtures/left/cases.json`" class="underline underline-offset-4 hover:text-hazard">52 real problems</a>.
      16 were still there, and it called none of them fixed. That is <NuxtLink to="/docs/claude-code-plugin/#how-far-to-trust-it" class="underline underline-offset-4 hover:text-hazard">a small set</NuxtLink>, so read the line it names.
    </figcaption>
  </figure>
</template>
