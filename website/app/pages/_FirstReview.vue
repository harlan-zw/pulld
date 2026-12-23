<script setup lang="ts">
import { doctorCommand, skillCommand, skillPrompt } from '~/quickstart'
import ReviewCommand from './_ReviewCommand.vue'
import ReviewExamples from './_ReviewExamples.vue'
import ReviewFeedback from './_ReviewFeedback.vue'

const methods = ['Coding agent', 'Terminal'] as const
const method = ref<(typeof methods)[number]>('Coding agent')
</script>

<template>
  <section id="first-review" class="pulld-band-chalk" aria-labelledby="first-review-heading">
    <div class="pulld-wrap grid items-center gap-9 lg:grid-cols-2 lg:gap-16">
      <div class="min-w-0 space-y-5">
        <h2 id="first-review-heading" class="pulld-section-h2">
          Review a change before you push.
        </h2>
        <div class="inline-flex rounded-full border border-ink/20 p-1" role="group" aria-label="Review method">
          <button
            v-for="option in methods"
            :key="option"
            type="button"
            class="min-h-11 px-4 rounded-full font-bold cursor-pointer hover:underline underline-offset-4"
            :class="method === option ? 'bg-ink text-chalk' : 'text-ink'"
            :aria-pressed="method === option"
            @click="method = option"
          >
            {{ option }}
          </button>
        </div>
        <div v-if="method === 'Coding agent'" class="space-y-3">
          <p class="font-bold">1. In your terminal, install the skill from your project.</p>
          <ReviewCommand :text="skillCommand" />
          <p class="font-bold">2. Open a new chat in that project. Paste this prompt.</p>
          <ReviewCommand :text="skillPrompt" prompt />
          <p class="text-base text-ink-muted">
            Your provider receives the diff and review context for tracked edits.
            If setup fails, you get a chat preview without a Pulldemon verdict.
          </p>
          <p class="text-base text-ink-muted">No edits? Ask for the latest commit instead.</p>
          <a href="https://github.com/harlan-zw/pulld/tree/main/skills/pulld-review" class="inline-flex items-center min-h-11 font-bold underline underline-offset-4 hover:text-vermilion-aa">
            Read the skill
          </a>
        </div>
        <div v-else class="space-y-3">
          <p class="text-lg text-ink-muted">
            Run this in your Git checkout. Pulldemon reviews branch commits first.
            With no branch changes, it checks staged and unstaged edits to tracked files.
          </p>
          <ReviewCommand />
          <p class="text-base text-ink-muted">
            Your provider receives the diff and review context. Results stay in your terminal.
            No relay or GitHub login required.
          </p>
          <p class="text-base text-ink-muted">
            For the latest commit in a clean checkout with at least two commits, run
            <code class="font-mono text-sm">npx pulldemon review --base HEAD~1</code>.
          </p>
        </div>
        <div class="border-t border-ink/20 pt-2">
          <details>
            <summary class="min-h-11 py-2.5 font-bold cursor-pointer hover:text-vermilion-aa">
              Check provider requirements
            </summary>
            <p>A CLI review needs Node.js 24+ and Linux with Bubblewrap. Macs are not supported yet.</p>
            <p>Run <code class="font-mono text-sm">{{ doctorCommand }}</code> to check your setup.</p>
            <p class="mt-2">
              Sandboxed Codex and OpenCode need a local API key. A CLI login alone won’t work.
              For a local model, use the HTTP driver with Ollama.
            </p>
            <a href="#providers" class="inline-flex items-center min-h-11 font-bold underline underline-offset-4">
              See provider commands
            </a>
          </details>
          <ReviewFeedback />
        </div>
      </div>
      <ReviewExamples />
    </div>
  </section>
</template>
