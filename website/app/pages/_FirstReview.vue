<script setup lang="ts">
import { doctorCommand } from '~/quickstart'
import ReviewCommand from './_ReviewCommand.vue'
</script>

<template>
  <section id="first-review" class="pulld-band-chalk" aria-labelledby="first-review-heading">
    <div class="pulld-wrap grid items-center gap-9 lg:grid-cols-2 lg:gap-16">
      <div class="space-y-5">
        <h2 id="first-review-heading" class="pulld-section-h2">
          Review a change before you push.
        </h2>
        <p class="max-w-lg text-lg text-ink-muted">
          Run this in a Git checkout with changes. Your agent provider receives the diff and review context.
          Results stay in your terminal. No relay or GitHub login required.
        </p>
        <ReviewCommand />
        <div class="max-w-lg text-base text-ink-muted">
          <p>Requires Node.js 24+, a compatible provider and Bubblewrap on Linux or Seatbelt on macOS.</p>
          <details class="mt-1">
            <summary class="min-h-11 py-2.5 font-bold text-ink cursor-pointer hover:text-vermilion-aa">
              Check provider requirements
            </summary>
            <p>Run <code class="font-mono text-sm">{{ doctorCommand }}</code> to check your setup.</p>
            <p class="mt-2">
              Sandboxed Codex and OpenCode need a local API key. A CLI login alone won’t work.
              For a local model, use the HTTP driver with Ollama.
            </p>
            <a href="#providers" class="inline-flex items-center min-h-11 text-ink font-bold underline underline-offset-4">
              See provider commands
            </a>
          </details>
        </div>
      </div>

      <article class="pulld-instrument pulld-instrument-light-shadow text-chalk">
        <header class="pulld-instrument-bar">
          <a
            href="https://github.com/harlan-zw/pulld/pull/160#discussion_r4911346084"
            class="inline-flex items-center gap-2 min-h-11 font-mono text-sm hover:text-mint"
          >
            <UIcon name="i-simple-icons-github" class="size-5" aria-hidden="true" />
            pulld #160
            <UIcon name="i-lucide-arrow-up-right" class="size-4" aria-hidden="true" />
          </a>
          <span class="text-chalk/70 text-sm">Review example</span>
        </header>
        <div class="p-5 sm:p-7">
          <h3 class="text-2xl leading-tight tracking-tight font-extrabold text-balance">
            The workflow ignored the encryption key.
          </h3>
          <p class="mt-2 text-base text-chalk/80">
            The docs promised encrypted snapshots. Pulldemon found that the GitHub Actions workflow never passed the public key.
          </p>
          <div class="mt-5 border-t border-chalk/15 pt-2">
            <a
              href="https://github.com/harlan-zw/pulld/commit/7fea7f1938c4150a39fa705b7aadd89c3a774c19"
              class="inline-flex items-center gap-2 min-h-11 font-mono text-sm font-bold text-mint hover:underline underline-offset-4"
            >
              <UIcon name="i-lucide-circle-check" class="size-5" aria-hidden="true" />
              Fixed in 7fea7f1
            </a>
            <p class="text-chalk/80">The workflow now passes <code class="font-mono text-sm text-chalk">PULLD_PUBLIC_KEY</code> to Pulldemon.</p>
          </div>
          <a
            href="https://github.com/harlan-zw/pulld/pull/160#issuecomment-7694863428"
            class="mt-2 inline-flex items-center min-h-11 text-sm font-bold underline underline-offset-4 hover:text-mint"
          >
            Read the updated review on GitHub
          </a>
        </div>
      </article>
    </div>
  </section>
</template>
